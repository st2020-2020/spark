package backend

import (
	"fmt"
	"net/url"
	"slices"
	"testing"

	"github.com/google/uuid"
)

func TestSearchRelevancePreservesFiltersAndKeysetPages(t *testing.T) {
	app, base := testBackend(t)
	owner := imageTestAccount(t, app, base, "search-owner")
	other := imageTestAccount(t, app, base, "search-other")
	tag := owner.do("POST", "/tags", map[string]string{"name": "tidal"}, uuid.NewString()).want(t, 201)["id"].(string)
	project := owner.do("POST", "/projects", map[string]any{"name": "Test project", "description": "", "focus_points": []string{}},
		uuid.NewString()).want(t, 201)["id"].(string)
	save := func(account *apiClient, title, body string, tagged, filed bool) string {
		t.Helper()
		id := uuid.NewString()
		req := collectionInput(id, body)
		req["manual_title"] = title
		if tagged {
			req["tag_ids"] = []string{tag}
		}
		if filed {
			req["project_ids"] = []string{project}
		}
		account.do("POST", "/collections", req, uuid.NewString()).want(t, 201)
		return id
	}
	exact := save(owner, "", "Tidal Log\nFirst-line title from the note", false, true)
	title := save(owner, "Printed Tidal Log", "synthetic note", false, true)
	tagged := save(owner, "Weather observations", "A tidal log for calibration", true, false)
	body := make([]string, 6)
	for i := range body {
		body[i] = save(owner, fmt.Sprintf("Synthetic entry %d", i), "A tidal log for calibration", false, false)
	}
	save(other, "Tidal Log", "private to the other synthetic account", false, false)
	// Equal ranks and timestamps must have a stable order independent of
	// insertion. These fixtures set the clock only for the two newest notes.
	if _, err := app.Pool.Exec(t.Context(), `UPDATE collections SET created_at='2030-01-01T12:00:00Z'
		WHERE id=ANY($1::uuid[])`, body[4:]); err != nil {
		t.Fatal(err)
	}
	pair := slices.Clone(body[4:])
	slices.Sort(pair)
	slices.Reverse(pair)
	want := append([]string{exact, title, tagged}, pair...)
	want = append(want, body[3], body[2], body[1], body[0])

	query := "/search?q=" + url.QueryEscape("TIDAL  log")
	ids := func(page map[string]any) []string {
		items := page["items"].([]any)
		out := make([]string, 0, len(items))
		for _, item := range items {
			row := item.(map[string]any)
			out = append(out, row["collection"].(map[string]any)["id"].(string))
			if len(row["snippets"].([]any)) == 0 {
				t.Error("a matched note is missing its source snippet")
			}
		}
		return out
	}
	relevant := query + "&sort=relevance&limit=2"
	page := owner.do("GET", relevant, nil, "").want(t, 200)
	cursor := page["next_cursor"].(string)
	result := ids(page)
	resultTitle := page["items"].([]any)[0].(map[string]any)["collection"].(map[string]any)["display_title"]
	if resultTitle != "Tidal Log" || !slices.Equal(result, want[:2]) {
		t.Fatalf("full title did not outrank newer matches: %v", result)
	}
	for i := 0; cursor != ""; i++ {
		if i >= len(want) {
			t.Fatal("relevance pagination did not terminate")
		}
		page = owner.do("GET", relevant+"&cursor="+url.QueryEscape(cursor), nil, "").want(t, 200)
		result = append(result, ids(page)...)
		cursor, _ = page["next_cursor"].(string)
	}
	if !slices.Equal(result, want) {
		t.Fatalf("inconsistent relevance order across pages: %v, want %v", result, want)
	}

	first := owner.do("GET", relevant, nil, "").want(t, 200)
	cursor = url.QueryEscape(first["next_cursor"].(string))
	for _, path := range []string{
		query + "&sort=recent&limit=2",
		relevant + "&project_id=" + project,
		"/search?q=tidal&sort=relevance&limit=2",
	} {
		res := owner.do("GET", path+"&cursor="+cursor, nil, "").want(t, 400)
		if res["error"].(map[string]any)["code"] != "invalid_cursor" {
			t.Fatalf("unexpected cursor boundary error: %v", res)
		}
	}
	other.do("GET", relevant+"&cursor="+cursor, nil, "").want(t, 400)
	owner.do("GET", query+"&sort=unrecognized", nil, "").want(t, 400)
	for _, route := range []string{query, query + "&sort=recent"} {
		if recent := ids(owner.do("GET", route, nil, "").want(t, 200)); !slices.Equal(recent[:2], pair) {
			t.Fatalf("legacy time ordering changed: %v", recent)
		}
	}
	if filtered := ids(owner.do("GET", relevant+"&project_id="+project, nil, "").want(t, 200)); !slices.Equal(filtered, want[:2]) {
		t.Fatalf("relevance did not respect the project filter: %v", filtered)
	}
}

func TestSearchRelevanceUsesDisplayedURLAndImageTitles(t *testing.T) {
	app, base := testBackend(t)
	owner := imageTestAccount(t, app, base, "search-display-title")
	uid := owner.do("GET", "/auth/session", nil, "").want(t, 200)["user"].(map[string]any)["id"].(string)
	objects, _, storage := newUploadStorageFixture(t)
	app.Assets = storage
	upload := confirmedImageTestUpload(t, app, uid, objects)

	exactMatches := []struct {
		id, title, address string
	}{
		{uuid.NewString(), "archive.example.test", "https://archive.example.test:8443/guide?x=1"},
		{uuid.NewString(), "2001:db8::37", "https://[2001:db8::37]:8443/guide"},
		{uuid.NewString(), "mixed.example.test", "HTTPS://mixed.example.test:8443/guide"},
		{uuid.NewString(), "2001:db8::42", "hTtP://[2001:db8::42]/"},
		{uuid.NewString(), "", ""},
	}
	for i := range exactMatches {
		req := collectionInput(exactMatches[i].id, "")
		req["document"] = map[string]any{"schema_version": 1, "content": map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph"}}}}
		if address := exactMatches[i].address; address != "" {
			req["original_url"] = address
		} else {
			req["upload_ids"] = []string{upload}
		}
		saved := owner.do("POST", "/collections", req, uuid.NewString()).want(t, 201)
		title := saved["display_title"].(string)
		if exactMatches[i].title != "" && title != exactMatches[i].title {
			t.Fatalf("unexpected display title: %q", title)
		}
		exactMatches[i].title = title
		if address, ok := req["original_url"].(string); ok {
			match := owner.do("POST", "/collections/lookup-url", map[string]string{"original_url": address}, "").want(t, 200)
			if !equalJSON(match["collection"], map[string]string{"id": exactMatches[i].id, "title": title}) {
				t.Fatalf("lookup title differs from the displayed hostname: %v", match)
			}
		}
	}
	for _, match := range exactMatches {
		req := collectionInput(uuid.NewString(), "Reference to "+match.title)
		req["manual_title"] = "Synthetic lower-ranked note"
		owner.do("POST", "/collections", req, uuid.NewString()).want(t, 201)
		path := "/search?sort=relevance&limit=1&q=" + url.QueryEscape(match.title)
		page := owner.do("GET", path, nil, "").want(t, 200)
		items := page["items"].([]any)
		if len(items) != 1 {
			t.Fatalf("display title %q was not searchable", match.title)
		}
		item := items[0].(map[string]any)
		if item["collection"].(map[string]any)["id"] != match.id ||
			item["snippets"].([]any)[0].(map[string]any)["field"] != "title" {
			t.Fatalf("display title %q did not outrank the body match: %v", match.title, item)
		}
		for _, sort := range []string{"", "&sort=recent"} {
			recent := owner.do("GET", "/search?q="+url.QueryEscape(match.title)+sort, nil, "").want(t, 200)["items"].([]any)
			if len(recent) != 2 || recent[1].(map[string]any)["collection"].(map[string]any)["id"] != match.id {
				t.Fatalf("recent search lost the older title %q: %v", match.title, recent)
			}
		}
	}
}
