package backend

import (
	"fmt"
	"net/http"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
)

func TestOrdinaryTextKeepsIndependentlyValidFields(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	owner := imageTestAccount(t, app, base, "text-validation")
	setImageTestBudget(owner, 1, 100_000, 100_000)
	useOrganizationConsent(t, owner, textImageTagsConsentVersion)
	project := projectForNote(t, owner, "花圃养护")
	cases := []struct {
		name, reply, status, stage, title, summary string
		tags, suggestions                          int
	}{
		{"short text only", `{"title":"花圃养护","summary":"检查滴灌接头。"}`,
			"succeeded", "", "花圃养护", "检查滴灌接头。", 0, 0},
		{"nullable candidates and known key case", `{"Title":"花圃日记","Summary":null,"project_candidates":null,"tag_candidates":null}`,
			"succeeded", "", "花圃日记", "", 0, 0},
		{"bad tag and independently valid project", fmt.Sprintf(`{"title":"花圃养护","summary":"检查滴灌接头。",
			"tag_candidates":[{"name":"花圃养护","evidence":[]},{"name":"伪造标签","evidence":[{"source_id":"original_text","quote":"不在材料中"}]}],
			"project_candidates":[{"project_id":%q,"reason":"同一主题","confidence":0.9,"evidence":[{"source_id":"original_text","quote":"花圃养护"}]}]}`, project),
			"partial", "organization_invalid_tag_evidence", "花圃养护", "检查滴灌接头。", 1, 1},
		{"bad list keeps the other fields", `{"title":"花圃养护","summary":"检查滴灌接头。","project_candidates":{"id":"ignored"}}`,
			"partial", "organization_invalid_project_list", "花圃养护", "检查滴灌接头。", 0, 0},
		{"unknown metadata never participates", `{"title":"花圃养护","action":{"summary":"不可显示","tag_candidates":[{"name":"花圃养护"}]}}`,
			"partial", "organization_unexpected_field", "花圃养护", "", 0, 0},
		{"invalid title with valid summary", `{"title":42,"summary":"只保留摘要"}`,
			"partial", "organization_invalid_title", "", "只保留摘要", 0, 0},
		{"conflicting title keys", `{"title":"花圃养护","Title":"花圃日记","project_candidates":[],"tag_candidates":[]}`,
			"failed", "organization_invalid_json", "", "", 0, 0},
		{"no usable text", `{"title":" ","summary":null,"tag_candidates":[{"name":"花圃养护"}],"project_candidates":[]}`,
			"failed", "organization_invalid_title", "", "", 0, 0},
		{"blank JSON mode body", "   ", "failed", "organization_invalid_json", "", "", 0, 0},
		{"nested result is not a root field", `{"result":{"title":"不能递归取值"}}`,
			"failed", "organization_unexpected_field", "", "", 0, 0},
		{"trailing object", `{"title":"花圃养护"} {"title":"不可读"}`,
			"failed", "organization_invalid_json", "", "", 0, 0},
	}
	var calls atomic.Int32
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, _ *http.Request) {
		i := int(calls.Add(1)) - 1
		if i >= len(cases) {
			t.Error("unexpected repeat model call")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		modelReply(w, "stop", cases[i].reply, map[string]int{"prompt_tokens": 1510, "completion_tokens": 62})
	})
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			id := uuid.NewString()
			body := collectionInput(id, "花圃养护，检查滴灌接头")
			owner.do("POST", "/collections", body, uuid.NewString()).want(t, 201)
			row := waitOrganization(t, owner, id, "succeeded", "partial", "failed")
			org := row["organization"].(map[string]any)
			title, _ := org["generated_title"].(string)
			summary, _ := org["summary"].(string)
			if org["status"] != tc.status || title != tc.title || summary != tc.summary {
				t.Fatalf("unexpected result for the independently valid fields: %v", org)
			}
			if len(row["tags"].([]any)) != tc.tags || len(row["projects"].([]any)) != tc.suggestions ||
				string(jsonBytes(row["document"])) != string(jsonBytes(body["document"])) {
				t.Fatalf("bad candidates reached the collection or its original text changed")
			}
			if tc.stage != "" {
				generate := org["stages"].([]any)[0].(map[string]any)
				wantCode := "organization_fields_discarded"
				if tc.status == "failed" {
					wantCode = "invalid_model_output"
				}
				if org["error_code"] != wantCode || generate["name"] != "generate" ||
					generate["status"] != tc.status || generate["error_code"] != tc.stage {
					t.Fatalf("unexpected stable diagnosis: %v", org)
				}
			}
		})
	}
	if got := calls.Load(); got != int32(len(cases)) {
		t.Fatalf("expected exactly one model call per capture, got %d", got)
	}
	usage := owner.do("GET", "/me/usage", nil, "").want(t, 200)
	if usage["settled_units"] != float64(1634*len(cases)) || usage["reserved_units"] != float64(0) {
		t.Fatal("each stopped response must settle once, including rejected generation")
	}
}

func TestOrdinaryTextOnlyClearsAssociationsForExplicitEmptyLists(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	owner := imageTestAccount(t, app, base, "text-validation-preserve")
	setImageTestBudget(owner, 1, 100_000, 100_000)
	useOrganizationConsent(t, owner, textImageTagsConsentVersion)
	project := projectForNote(t, owner, "花圃养护")
	manualProject := projectForNote(t, owner, "人工项目")
	manualTag := owner.do("POST", "/tags", map[string]any{"name": "人工标签"}, uuid.NewString()).want(t, 201)["id"].(string)

	replies := []string{
		fmt.Sprintf(`{"title":"花圃养护","tag_candidates":[{"name":"花圃养护"}],
			"project_candidates":[{"project_id":%q,"reason":"同一主题","confidence":0.9,"evidence":[{"source_id":"original_text","quote":"花圃养护"}]}]}`, project),
		`{"title":"已复核","summary":"只返回文字。","tag_candidates":null}`,
		`{"title":"保持建议","tag_candidates":{"wrong":"shape"},"project_candidates":{"wrong":"shape"}}`,
		`{"title":"维持记录","tag_candidates":[],"project_candidates":null}`,
		`{"title":"明确无候选","tag_candidates":[],"project_candidates":[]}`,
	}
	var calls atomic.Int32
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, _ *http.Request) {
		i := int(calls.Add(1)) - 1
		if i >= len(replies) {
			t.Error("unexpected repeat model call")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		modelReply(w, "stop", replies[i], map[string]int{"prompt_tokens": 1510, "completion_tokens": 113})
	})
	id := uuid.NewString()
	body := collectionInput(id, "花圃养护，检查滴灌接头")
	body["project_ids"] = []string{manualProject}
	body["tag_ids"] = []string{manualTag}
	owner.do("POST", "/collections", body, uuid.NewString()).want(t, 201)
	path := "/collections/" + id + "/organization"
	for i, want := range []struct {
		state          string
		tags, projects int
	}{{"succeeded", 2, 2}, {"succeeded", 2, 2}, {"partial", 2, 2}, {"succeeded", 1, 2}, {"succeeded", 1, 1}} {
		if i > 0 {
			owner.do("POST", path, nil, uuid.NewString()).want(t, 202)
		}
		row := waitOrganization(t, owner, id, "succeeded", "partial", "failed")
		org := row["organization"].(map[string]any)
		if org["status"] != want.state || len(row["tags"].([]any)) != want.tags || len(row["projects"].([]any)) != want.projects ||
			calls.Load() != int32(i+1) || row["content_version"] != float64(1) {
			t.Fatalf("round %d: candidate lists changed previous decisions unexpectedly: %v", i+1, org)
		}
	}
	row := owner.do("GET", "/collections/"+id, nil, "").want(t, 200)
	if p, tag := row["projects"].([]any)[0].(map[string]any), row["tags"].([]any)[0].(map[string]any); p["project_id"] != manualProject ||
		p["decision"] != "manual" || tag["tag_id"] != manualTag || tag["decision"] != "manual" {
		t.Fatal("the user's choices did not survive an explicit empty result")
	}
}
