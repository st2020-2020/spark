package backend

import (
	"net/url"
	"testing"

	"github.com/google/uuid"
)

func TestCollectionURLLookupIsPrivateExactAndReadOnly(t *testing.T) {
	app, base := testBackend(t)
	owner := imageTestAccount(t, app, base, "lookup-owner")
	owner.invite("INVITE-LOOKUP-0001")
	other := newClient(t, app, base)
	other.csrf = other.do("POST", "/auth/register", other.registration("lookup-other@example.test", "INVITE-LOOKUP-0001"), "").
		want(t, 201)["csrf_token"].(string)
	const route = "/collections/lookup-url"
	const original = "https://example.test/guide?q=%2F#part"
	save := func(account *apiClient, raw, title string) string {
		t.Helper()
		id := uuid.NewString()
		request := collectionInput(id, "synthetic note")
		request["original_url"], request["manual_title"] = raw, title
		account.do("POST", "/collections", request, uuid.NewString()).want(t, 201)
		return id
	}
	lookup := func(account *apiClient, raw string) any {
		t.Helper()
		body := account.do("POST", route, map[string]string{"original_url": raw}, "").want(t, 200)
		coll, ok := body["collection"]
		if !ok {
			t.Fatal("lookup omitted the nullable collection")
		}
		return coll
	}
	first := save(owner, original, "第一条合成收藏")
	later := save(owner, original, "最近的标题")
	foreignURL := "https://example.test/other-account"
	save(other, foreignURL, "另一个账号")
	if result := lookup(owner, " \t"+original+"\n"); !equalJSON(result, map[string]any{"id": later, "title": "最近的标题"}) {
		t.Fatalf("lookup did not return the newest minimal match: %v", result)
	}
	for _, address := range []string{
		foreignURL, "https://example.test/guide?q=%2f#part", "https://example.test/guide?q=%2F#other",
		"https://example.test/guide?q=other#part",
	} {
		if result := lookup(owner, address); result != nil {
			t.Fatalf("lookup ignored account or exact original URL: %v", result)
		}
	}
	if result := lookup(other, original); result != nil {
		t.Fatal("another account discovered the owner's collection")
	}
	owner.do("DELETE", "/collections/"+later, map[string]int{"base_resource_version": 1}, "").want(t, 200)
	if result := lookup(owner, original); !equalJSON(result, map[string]any{"id": first, "title": "第一条合成收藏"}) {
		t.Fatalf("lookup matched a trashed note: %v", result)
	}
	if row := owner.do("GET", "/collections/"+first, nil, "").want(t, 200); row["resource_version"] != float64(1) || row["read_at"] != nil {
		t.Fatal("lookup changed the collection or marked it read")
	}
	body := map[string]string{"original_url": original}
	owner.withHeaders("POST", route, body, "", map[string]string{"X-CSRF-Token": ""}).want(t, 403)
	owner.withHeaders("POST", route, body, "", map[string]string{"Origin": "https://unrelated.example.test"}).want(t, 403)
	newClient(t, app, base).do("POST", route, body, "").want(t, 401)
	owner.do("POST", route+"?original_url="+url.QueryEscape(original), body, "").want(t, 400)
	owner.do("POST", route, map[string]string{"original_url": "file:///synthetic"}, "").want(t, 422)
}

func TestSavedPlainTextURLCanBeLookedUpBeforeChineseProse(t *testing.T) {
	app, base := testBackend(t)
	owner := imageTestAccount(t, app, base, "lookup-prose")
	const address = "https://example.test/guide?q=%2F#section"
	id := uuid.NewString()
	note := collectionInput(id, "阅读 "+address+"\u3000下周讨论")
	note["manual_title"] = "参考资料"
	saved := owner.do("POST", "/collections", note, uuid.NewString()).want(t, 201)
	if saved["original_url"] != address {
		t.Fatalf("saved URL = %v, want %s", saved["original_url"], address)
	}
	match := owner.do("POST", "/collections/lookup-url", map[string]string{"original_url": address}, "").want(t, 200)
	if !equalJSON(match["collection"], map[string]string{"id": id, "title": "参考资料"}) {
		t.Fatalf("could not find saved URL: %v", match)
	}
}
