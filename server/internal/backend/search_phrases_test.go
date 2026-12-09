package backend

import (
	"encoding/json"
	"net/url"
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v5"
)

func TestSearchPhrasesKeepOnlyUsableEntries(t *testing.T) {
	raw := json.RawMessage(`["编辑冲突"," 同时编辑 ","ＡＩ助手","ai助手","离线冲突处理","冲",
		"https://example.test/x","www.example.test","多行\n说法",42,null,"一二三四五六七八九十一二三四五六七八九十一二三四五",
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
	setPhrases(phraseOnly, "同时编辑", "编辑冲突")
	save(other, "另一个账号的离线冲突处理")

	query := "/search?q=" + url.QueryEscape("两台设备同时编辑怎么办")
	relevant := query + "&sort=relevance&limit=1"
	first, cursor := search(owner, relevant)
	second, rest := search(owner, relevant+"&cursor="+url.QueryEscape(cursor))
	if len(first) != 1 || first[0] != (hit{id: original}) || len(second) != 1 || second[0] != (hit{phraseOnly, "同时编辑"}) {
		t.Fatalf("phrase-only hit did not follow the original match: %v then %v", first, second)
	}
	if rest != "" {
		if more, _ := search(owner, relevant+"&cursor="+url.QueryEscape(rest)); len(more) != 0 {
			t.Fatalf("pagination past the phrase tier returned extra notes: %v", more)
		}
	}
	if recent, _ := search(owner, query); len(recent) != 2 || recent[0].id != phraseOnly {
		t.Fatalf("time order should include the phrase hit by creation time: %v", recent)
	}
	if forward, _ := search(owner, "/search?q="+url.QueryEscape("编辑冲")); len(forward) != 1 || forward[0] != (hit{phraseOnly, "编辑冲突"}) {
		t.Fatalf("a term inside a phrase did not match: %v", forward)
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
	if got := detail(); len(got) != 2 || got[0] != "同时编辑" {
		t.Fatalf("detail did not show the current phrases: %v", got)
	}
	exclusion := "/collections/" + phraseOnly + "/ai-exclusion"
	owner.do("PUT", exclusion, map[string]any{"excluded": true}, "").want(t, 200)
	if hits, _ := search(owner, "/search?q="+url.QueryEscape("编辑冲突")); len(hits) != 0 || detail() != nil {
		t.Fatalf("an excluded note still used its phrases: %v", hits)
	}
	owner.do("PUT", exclusion, map[string]any{"excluded": false}, "").want(t, 200)
	if _, err := app.Pool.Exec(ctx, `UPDATE collections SET content_version=content_version+1 WHERE id=$1`, phraseOnly); err != nil {
		t.Fatal(err)
	}
	if hits, _ := search(owner, "/search?q="+url.QueryEscape("编辑冲突")); len(hits) != 0 || detail() != nil {
		t.Fatalf("phrases for an older content version still applied: %v", hits)
	}
}
