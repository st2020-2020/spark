package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"spark/apps/desktop/internal/auth"
)

func TestIsPlainParagraphDocument(t *testing.T) {
	validCases := []struct {
		name string
		doc  *SparkDocument
	}{
		{
			name: "single empty paragraph",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type:    "doc",
					Content: []BlockNode{{Type: "paragraph"}},
				},
			},
		},
		{
			name: "multiple paragraphs with empty paragraph and adjacent plain text",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type: "doc",
					Content: []BlockNode{
						{
							Type: "paragraph",
							Content: []InlineNode{
								{Type: "text", Text: "第一段"},
								{Type: "text", Text: "续接"},
							},
						},
						{Type: "paragraph"},
						{
							Type:    "paragraph",
							Content: []InlineNode{{Type: "text", Text: "   "}},
						},
					},
				},
			},
		},
	}
	for _, tc := range validCases {
		if !IsPlainParagraphDocument(tc.doc) {
			t.Errorf("%s: expected plain paragraph document to be editable", tc.name)
		}
	}

	invalidCases := []struct {
		name string
		doc  *SparkDocument
	}{
		{name: "nil doc", doc: nil},
		{name: "wrong schema version", doc: &SparkDocument{SchemaVersion: 2, Content: DocumentRoot{Type: "doc", Content: []BlockNode{{Type: "paragraph"}}}}},
		{name: "empty root", doc: &SparkDocument{SchemaVersion: 1, Content: DocumentRoot{Type: "doc"}}},
		{
			name: "bullet list",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content:       DocumentRoot{Type: "doc", Content: []BlockNode{{Type: "bulletList"}}},
			},
		},
		{
			name: "hardBreak inside paragraph",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type: "doc",
					Content: []BlockNode{{
						Type:    "paragraph",
						Content: []InlineNode{{Type: "text", Text: "a"}, {Type: "hardBreak"}, {Type: "text", Text: "b"}},
					}},
				},
			},
		},
		{
			name: "bold mark",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type: "doc",
					Content: []BlockNode{{
						Type:    "paragraph",
						Content: []InlineNode{{Type: "text", Text: "加粗", Marks: []TextMark{{Type: "bold"}}}},
					}},
				},
			},
		},
		{
			name: "link mark",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type: "doc",
					Content: []BlockNode{{
						Type:    "paragraph",
						Content: []InlineNode{{Type: "text", Text: "链接", Marks: []TextMark{{Type: "link", Attrs: map[string]any{"href": "https://example.test"}}}}},
					}},
				},
			},
		},
		{
			name: "paragraph with attrs",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type:    "doc",
					Content: []BlockNode{{Type: "paragraph", Attrs: map[string]any{"align": "center"}}},
				},
			},
		},
		{
			name: "text node with embedded LF",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type:    "doc",
					Content: []BlockNode{{Type: "paragraph", Content: []InlineNode{{Type: "text", Text: "line1\nline2"}}}},
				},
			},
		},
		{
			name: "text node with embedded CR",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type:    "doc",
					Content: []BlockNode{{Type: "paragraph", Content: []InlineNode{{Type: "text", Text: "line1\rline2"}}}},
				},
			},
		},
		{
			name: "text node with embedded NUL",
			doc: &SparkDocument{
				SchemaVersion: 1,
				Content: DocumentRoot{
					Type:    "doc",
					Content: []BlockNode{{Type: "paragraph", Content: []InlineNode{{Type: "text", Text: "abc\x00def"}}}},
				},
			},
		},
	}
	for _, tc := range invalidCases {
		if IsPlainParagraphDocument(tc.doc) {
			t.Errorf("%s: expected non-plain document to be rejected", tc.name)
		}
	}
}

func TestBuildPlainParagraphDocumentPreservesWhitespaceAndEmptyParagraphs(t *testing.T) {
	samples := []string{
		"",
		"\n",
		"   ",
		"   \n\n  ",
		"第一段\n\n  第二段带缩进  \n",
	}
	for _, s := range samples {
		doc := BuildPlainParagraphDocument(s)
		if !IsPlainParagraphDocument(&doc) {
			t.Fatalf("sample %q produced non-plain document: %+v", s, doc)
		}
		if got := doc.PlainText(); got != s {
			t.Fatalf("round-trip mismatch for %q: got %q", s, got)
		}
	}
}

func TestValidateEditInput(t *testing.T) {
	if err := ValidateEditInput("", "", "   \n\n  ", "https://example.test", false); err != nil {
		t.Fatalf("whitespace body with originalURL should be valid: %v", err)
	}
	if err := ValidateEditInput("", "", "   \n\n  ", "", true); err != nil {
		t.Fatalf("whitespace body with attachments should be valid: %v", err)
	}
	if err := ValidateEditInput("", "", "   ", "", false); err == nil {
		t.Fatal("expected empty body without URL or attachments to fail")
	}
	if err := ValidateEditInput("bad\x00title", "", "ok", "", false); err == nil {
		t.Fatal("expected NUL byte in title to fail")
	}
}

func TestClientLoginEditScopeAndPatchReplay(t *testing.T) {
	var gotCapHeader, gotIdemKey, gotMethod, gotPath string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/desktop/login":
			gotCapHeader = r.Header.Get(DesktopEditScopeHeader)
			canEdit := true
			_ = json.NewEncoder(w).Encode(DesktopTokenResult{
				Token:        "tok_1234567890abcdef1234567890",
				AccountID:    "5f8cf77e-582a-4794-be8a-75986a26d11b",
				AccountLabel: "a@example.test",
				CanEdit:      &canEdit,
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/collections/col-1":
			gotMethod = r.Method
			gotPath = r.URL.Path
			gotIdemKey = r.Header.Get("Idempotency-Key")
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.Header().Set("Idempotent-Replayed", "true")
			_ = json.NewEncoder(w).Encode(Collection{
				ID:             "col-1",
				DisplayTitle:   "Updated",
				ManualTitle:    "Updated",
				ContentVersion: 2,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client, err := NewClient(srv.URL, true)
	if err != nil {
		t.Fatal(err)
	}
	res, err := client.Login(context.Background(), LoginRequest{Email: "a@example.test", Password: "pw"})
	if err != nil {
		t.Fatal(err)
	}
	if gotCapHeader != DesktopEditScopeValue {
		t.Fatalf("expected header %q, got %q", DesktopEditScopeValue, gotCapHeader)
	}
	if res.CanEdit == nil || !*res.CanEdit {
		t.Fatalf("expected can_edit=true, got %v", res.CanEdit)
	}

	sess := auth.StoredSession{Origin: srv.URL, Token: res.Token, AccountID: res.AccountID}
	col, replayed, err := client.UpdateCollectionRaw(context.Background(), sess, "col-1", "edit-1234567890abcdef", []byte(`{"base_content_version":1,"manual_title":"Updated"}`))
	if err != nil {
		t.Fatal(err)
	}
	if !replayed || col.ContentVersion != 2 {
		t.Fatalf("expected replayed=true and version=2, got replayed=%v col=%+v", replayed, col)
	}
	if gotMethod != http.MethodPatch || gotPath != "/api/v1/collections/col-1" || gotIdemKey != "edit-1234567890abcdef" {
		t.Fatalf("unexpected patch request: %s %s key=%s", gotMethod, gotPath, gotIdemKey)
	}
	if _, hasURL := gotBody["original_url"]; hasURL {
		t.Fatal("PATCH payload must not contain original_url")
	}
}
