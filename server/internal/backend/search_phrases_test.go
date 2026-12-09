package backend

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v5"
)

func TestSearchPhrasesKeepOnlyUsableEntries(t *testing.T) {
	raw := json.RawMessage(`["编辑冲突"," 同时编辑 ","ＡＩ助手","ai助手","离线冲突处理","冲",
		"https://example.test/x","ｗｗｗ．example.test","查看 www.example.test","多行\n说法","多行\u2028说法","多行\u2029说法",
		42,null,"一二三四五六七八九十一二三四五六七八九十一二三四五",
		"sync conflict","标签同名","p1","p2","p3","p4","p5","p6","p7","p8"]`)
	got := searchPhrases(raw, "离线冲突处理", []modelTag{{Name: "标签同名"}})
	want := []string{"编辑冲突", "同时编辑", "ＡＩ助手", "sync conflict", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"}
	if !slices.Equal(got, want) {
		t.Fatalf("unexpected phrases:\n got %q\nwant %q", got, want)
	}
	for _, malformed := range []string{``, `null`, `"同时编辑"`, `{"a":1}`} {
		if got := searchPhrases(json.RawMessage(malformed), "", nil); got == nil || len(got) != 0 {
			t.Fatalf("malformed field %q should give an empty list, got %q", malformed, got)
		}
	}
}

func TestBadSearchPhrasesLeaveTheResultUntouched(t *testing.T) {
	schema, err := jsonschema.CompileString("organization-result.json", organizationResultSchema)
	if err != nil {
		t.Fatal(err)
	}
	w := &TextWorker{Schema: schema}
	for _, input := range []textInput{{}, {webArchive: true}} {
		for _, phrases := range []string{`"not a list"`, `[1,"https://x.test"]`, `["同时编辑"]`} {
			raw := `{"title":"合成标题","summary":null,"tag_candidates":[],"project_candidates":[],"search_phrases":` + phrases + `}`
			result, err := w.validateResult(raw, input)
			if err != nil || result.Title != "合成标题" || result.validationIssue != "" {
				t.Fatalf("phrases %s changed the result (web archive %v): %v %+v", phrases, input.webArchive, err, result)
			}
			if want := phrases == `["同时编辑"]`; want != (len(result.SearchPhrases) == 1) {
				t.Fatalf("unexpected phrases kept for %s: %q", phrases, result.SearchPhrases)
			}
		}
	}
}

func TestMatchSearchPhraseDirections(t *testing.T) {
	phrases := []string{"同步", "同时编辑", "Sync Conflict"}
	for _, tc := range []struct {
		term, want string
		ok         bool
	}{
		{"时编", "同时编辑", true},                // the term appears in a phrase
		{"两台设备同时编辑怎么办", "同时编辑", true},       // a long enough phrase appears in the term
		{"数据同步方案", "", false},               // two-character phrases do not match inside a term
		{"conflict", "Sync Conflict", true}, // terms arrive lower-cased
		{"冲突", "", false},
	} {
		got, ok := matchSearchPhrase(phrases, tc.term)
		if ok != tc.ok || got != tc.want {
			t.Errorf("%q: got %q %v, want %q %v", tc.term, got, ok, tc.want, tc.ok)
		}
	}
}

func TestSearchMatchesCurrentPhrasesAfterOriginalHits(t *testing.T) {
	app, base := testBackend(t)
	owner := imageTestAccount(t, app, base, "phrase-owner")
	other := imageTestAccount(t, app, base, "phrase-other")
	uid := owner.do("GET", "/auth/session", nil, "").want(t, 200)["user"].(map[string]any)["id"].(string)
	ctx := t.Context()
	save := func(account *apiClient, body string) string {
		t.Helper()
		id := uuid.NewString()
		account.do("POST", "/collections", collectionInput(id, body), uuid.NewString()).want(t, 201)
		return id
	}
	setPhrases := func(id string, phrases ...string) {
		t.Helper()
		run := uuid.NewString()
		if _, err := app.Pool.Exec(ctx, `INSERT INTO organization_runs
			(id,user_id,collection_id,content_version,user_policy_version,collection_policy_version,status,applied_at)
			SELECT $3,u.id,c.id,c.content_version,u.ai_policy_version,c.ai_policy_version,'succeeded',now()
			FROM collections c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1 AND c.id=$2`, uid, id, run); err != nil {
			t.Fatal(err)
		}
		if _, err := app.Pool.Exec(ctx, `INSERT INTO organization_current(user_id,collection_id,run_id,content_version,generated_title,search_phrases)
			SELECT c.user_id,c.id,$3,c.content_version,'',$4 FROM collections c WHERE c.user_id=$1 AND c.id=$2`, uid, id, run, jsonBytes(phrases)); err != nil {
			t.Fatal(err)
		}
	}
	type hit struct{ id, phrase string }
	search := func(account *apiClient, path string) ([]hit, string) {
		t.Helper()
		page := account.do("GET", path, nil, "").want(t, 200)
		var out []hit
		for _, item := range page["items"].([]any) {
			row := item.(map[string]any)
			h := hit{id: row["collection"].(map[string]any)["id"].(string)}
			for _, s := range row["snippets"].([]any) {
				if s := s.(map[string]any); s["field"] == "search_phrase" {
					h.phrase = s["text"].(string)
				}
			}
			out = append(out, h)
		}
		next, _ := page["next_cursor"].(string)
		return out, next
	}

	// The phrase-only note is the newest, so only the tier keeps it last.
	original := save(owner, "两台设备同时编辑怎么办的讨论记录")
	short := save(owner, "数据方案草稿")
	setPhrases(short, "同步")
	phraseOnly := save(owner, "离线冲突处理")
	setPhrases(phraseOnly, "同时编辑", "编辑冲突", "离线冲突")
	otherPhrase := save(owner, "同步手册")
	setPhrases(otherPhrase, "同时编辑")
	if _, err := app.Pool.Exec(ctx, `UPDATE collections SET created_at='2090-01-01 UTC' WHERE id=ANY($1::uuid[])`,
		[]string{phraseOnly, otherPhrase}); err != nil {
		t.Fatal(err)
	}
	save(other, "另一个账号的离线冲突处理")

	query := "/search?q=" + url.QueryEscape("两台设备同时编辑怎么办")
	relevant := query + "&sort=relevance&limit=1"
	hi, lo := max(phraseOnly, otherPhrase), min(phraseOnly, otherPhrase)
	want := []hit{{id: original}, {hi, "同时编辑"}, {lo, "同时编辑"}}
	var cursor string
	for _, expected := range want {
		path := relevant
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		page, next := search(owner, path)
		if len(page) != 1 || page[0] != expected {
			t.Fatalf("wrong page across relevance tiers: got %v, want %v", page, expected)
		}
		cursor = next
	}
	if cursor != "" {
		t.Fatal("pagination continued past the last phrase-only hit")
	}
	if recent, _ := search(owner, query); len(recent) != 3 || recent[0].id != hi || recent[1].id != lo || recent[2].id != original {
		t.Fatalf("time order should include the phrase hit by creation time: %v", recent)
	}
	if forward, _ := search(owner, "/search?q="+url.QueryEscape("编辑冲")); len(forward) != 1 || forward[0] != (hit{phraseOnly, "编辑冲突"}) {
		t.Fatalf("a term inside a phrase did not match: %v", forward)
	}
	if mixed, _ := search(owner, "/search?q="+url.QueryEscape("离线 编辑冲")); len(mixed) != 1 ||
		mixed[0] != (hit{phraseOnly, "编辑冲突"}) {
		t.Fatalf("multi-term search did not restrict the phrase snippet to the missing term: %v", mixed)
	}
	if direct, _ := search(owner, "/search?q="+url.QueryEscape("离线冲突")); len(direct) != 1 ||
		direct[0] != (hit{id: phraseOnly}) {
		t.Fatalf("a redundant phrase was used to explain an original hit: %v", direct)
	}
	if none, _ := search(owner, "/search?q="+url.QueryEscape("数据同步方案")); len(none) != 0 {
		t.Fatalf("a two-character phrase matched inside a longer term: %v", none)
	}
	if foreign, _ := search(other, "/search?q="+url.QueryEscape("编辑冲突")); len(foreign) != 0 {
		t.Fatalf("another account matched the owner's phrases: %v", foreign)
	}

	detail := func() []any {
		org := owner.do("GET", "/collections/"+phraseOnly, nil, "").want(t, 200)["organization"].(map[string]any)
		phrases, _ := org["search_phrases"].([]any)
		return phrases
	}
	if got := detail(); len(got) != 3 || got[0] != "同时编辑" {
		t.Fatalf("detail did not show the current phrases: %v", got)
	}
	exclusion := "/collections/" + phraseOnly + "/ai-exclusion"
	owner.do("PUT", exclusion, map[string]any{"excluded": true}, "").want(t, 200)
	if hits, _ := search(owner, "/search?q="+url.QueryEscape("编辑冲突")); len(hits) != 0 || detail() != nil {
		t.Fatalf("an excluded note still used its phrases: %v", hits)
	}
	owner.do("PUT", exclusion, map[string]any{"excluded": false}, "").want(t, 200)
	owner.do("PATCH", "/collections/"+phraseOnly, map[string]any{
		"base_content_version": 1, "document": textDocument("更新了笔记正文"),
	}, "").want(t, 200)
	if hits, _ := search(owner, "/search?q="+url.QueryEscape("编辑冲突")); len(hits) != 0 || detail() != nil {
		t.Fatalf("phrases for an older content version still applied: %v", hits)
	}
}

func TestReorganizingSameContentReplacesSearchPhrasesWithoutExportingThem(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	owner := imageTestAccount(t, app, base, "phrase-reorganize")
	setImageTestBudget(owner, 1, 1_000_000, 1_000_000)
	useOrganizationConsent(t, owner, "spark-ai-v1")
	const oldPhrase, newPhrase = "钟表部件保养", "发条走时调校"
	const original = "按周检查走时机构"
	var calls atomic.Int32
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, r *http.Request) {
		readImageTextRequest(t, r)
		phrase := oldPhrase
		if calls.Add(1) > 1 {
			phrase = newPhrase
		}
		modelReply(w, "stop", string(jsonBytes(map[string]any{
			"title": "保养记录", "tag_candidates": []any{}, "project_candidates": []any{}, "search_phrases": []string{phrase, "https://x.test"},
		})), map[string]int{"prompt_tokens": 100, "completion_tokens": 40})
	})
	id := uuid.NewString()
	path := "/collections/" + id
	owner.do("POST", "/collections", collectionInput(id, original), uuid.NewString()).want(t, 201)
	first := waitOrganization(t, owner, id, "succeeded")
	check := func(row map[string]any, phrase string) {
		t.Helper()
		org := row["organization"].(map[string]any)
		phrases, _ := org["search_phrases"].([]any)
		if len(phrases) != 1 || phrases[0] != phrase || row["content_version"] != first["content_version"] {
			t.Fatalf("unexpected phrase write for the unchanged content version: %v", phrases)
		}
	}
	check(first, oldPhrase)
	key := uuid.NewString()
	run := owner.do("POST", path+"/organization", nil, key).want(t, 202)["run_id"]
	second := waitOrganization(t, owner, id, "succeeded")
	check(second, newPhrase)
	if run == first["organization"].(map[string]any)["run_id"] || run != second["organization"].(map[string]any)["run_id"] {
		t.Fatal("explicit reorganization did not apply a new run")
	}
	replay := owner.do("POST", path+"/organization", nil, key)
	if replay.want(t, 202)["run_id"] != run || replay.header.Get("Idempotent-Replayed") != "true" || calls.Load() != 2 {
		t.Fatal("replay started another paid run")
	}
	for phrase, want := range map[string]int{oldPhrase: 0, newPhrase: 1} {
		if hits := owner.do("GET", "/search?q="+url.QueryEscape(phrase), nil, "").want(t, 200)["items"].([]any); len(hits) != want {
			t.Errorf("search returned %d hits for %q, want %d", len(hits), phrase, want)
		}
	}
	uid := owner.do("GET", "/auth/session", nil, "").want(t, 200)["user"].(map[string]any)["id"].(string)
	account := exportAccount{owner, uid}
	for _, format := range []string{"json", "markdown"} {
		response, err := account.download(t, format)
		if err != nil {
			t.Fatal(err)
		}
		var preserved bool
		for _, data := range archiveFiles(t, response) {
			if strings.Contains(data, "search_phrases") || strings.Contains(data, oldPhrase) || strings.Contains(data, newPhrase) {
				t.Fatalf("%s export contained the derived phrases", format)
			}
			preserved = preserved || strings.Contains(data, original)
		}
		if !preserved {
			t.Fatalf("%s export missed the original material", format)
		}
		expireExport(t, account)
	}
}
