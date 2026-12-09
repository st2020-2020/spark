package backend

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v5"
)

func TestWebArchiveKeepsIndependentlyValidFields(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	admin := imageTestAccount(t, app, base, "archive-validation-budget")
	setImageTestBudget(admin, 1, 50_000, 25_000)
	owner := signedExportAccount(t, app, base, "archive-validation-owner")
	useOrganizationConsent(t, owner.apiClient, extensionArchiveConsentVersion)
	ext := newClient(t, app, base)
	headers := extensionHeaders(t, exchangeTestExtension(ext, approveTestExtension(t, owner)))
	project := projectForNote(t, owner.apiClient, "花园滴灌")
	// A compact generation prompt can still receive a valid, longer reply.
	quote := strings.Repeat("检查水管接头。", 9)
	summary := strings.Repeat("逐段检查滴灌支线。", 11)
	var calls atomic.Int32
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		input := readImageTextRequest(t, r)
		if len(input.Projects) != 1 || input.Projects[0].ID != project {
			t.Error("fixture project was not offered")
		}
		result := map[string]any{
			"title": "花园滴灌维护", "summary": summary,
			"tag_candidates": []any{
				map[string]any{"name": "花园滴灌", "evidence": []any{}},
				map[string]any{"name": "伪造标签", "evidence": []modelEvidence{{SourceID: "page_title", Quote: "不存在的引文"}}},
			},
			"project_candidates": []modelProject{{ID: project, Reason: strings.Repeat("巡检范围一致。", 12), Confidence: .96,
				Evidence: []modelEvidence{{SourceID: "page_title", Quote: "花园滴灌"}, {SourceID: "original_text", Quote: quote}}}},
		}
		modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 100, "completion_tokens": 50})
	})

	id := uuid.NewString()
	ext.withHeaders("POST", "/extension/collections", map[string]any{
		"id": id, "manual_title": "花园滴灌维护周记", "selected_text": quote,
		"original_url": "https://example.test/synthetic-garden", "project_ids": []string{},
	}, uuid.NewString(), headers).want(t, 201)
	row := waitOrganization(t, owner.apiClient, id, "succeeded", "partial", "failed")
	org := row["organization"].(map[string]any)
	requireTextPromptVersion(t, app, org["run_id"].(string), "text-v1+phrases-v1")
	if org["status"] != "partial" || org["error_code"] != "web_archive_fields_discarded" ||
		org["generated_title"] != "花园滴灌维护" || org["summary"] != summary {
		t.Fatalf("valid fields did not survive the rejected tag: %v", org)
	}
	if stages := org["stages"].([]any); stages[0].(map[string]any)["error_code"] != "web_archive_invalid_tag_evidence" {
		t.Fatal("the run omitted a stable tag validation diagnosis")
	}
	if tags := row["tags"].([]any); len(tags) != 1 || tags[0].(map[string]any)["path"] != "花园滴灌" {
		t.Fatal("the literal label with an empty evidence list was lost or the false label was saved")
	}
	if projects := row["projects"].([]any); len(projects) != 1 ||
		projects[0].(map[string]any)["project_id"] != project || projects[0].(map[string]any)["decision"] != "auto" {
		t.Fatal("the independently verified project was lost")
	}
	if org["web_archive_status"] != "linked" || org["web_archive_recovery_available"] == true || calls.Load() != 1 {
		t.Fatal("partial completion should retain filing without another attempt")
	}
	var rows, normalSettlements int
	if err := app.Pool.QueryRow(t.Context(), `SELECT count(*),count(*) FILTER (WHERE state='settled' AND error_code IS NULL AND actual_units=200)
		FROM usage_reservations WHERE user_id=$1 AND run_id=$2`, owner.uid, org["run_id"]).Scan(&rows, &normalSettlements); err != nil ||
		rows != 1 || normalSettlements != 1 {
		t.Fatalf("expected one successful provider settlement: %d/%d %v", normalSettlements, rows, err)
	}
}

func TestWebArchiveInvalidFilingDoesNotFallBackToAcceptedTags(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	admin := imageTestAccount(t, app, base, "archive-no-fallback-budget")
	setImageTestBudget(admin, 1, 100_000, 90_000)
	owner := signedExportAccount(t, app, base, "archive-no-fallback-owner")
	other := signedExportAccount(t, app, base, "archive-no-fallback-other")
	useOrganizationConsent(t, owner.apiClient, extensionArchiveConsentVersion)
	ext := newClient(t, app, base)
	headers := extensionHeaders(t, exchangeTestExtension(ext, approveTestExtension(t, owner)))
	owned := projectForNote(t, owner.apiClient, "园艺养护")
	foreign := projectForNote(t, other.apiClient, "另一个账号的项目")
	const filingTitle = "园艺养护周记"
	evidence := []modelEvidence{{SourceID: "page_title", Quote: "园艺养护"}}
	validProject := modelProject{ID: owned, Reason: "同一主题", Evidence: evidence, Confidence: .96}
	var calls atomic.Int32
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		input := readImageTextRequest(t, r)
		result := map[string]any{
			"title": "园艺养护记录", "tag_candidates": []modelTag{{Name: "园艺养护"}},
			"project_candidates": []modelProject{},
		}
		project := validProject
		switch input.Sources[0].Text {
		case "合成外账号候选":
			project.ID = foreign
		case "合成错误引文":
			project.Evidence = []modelEvidence{{SourceID: "page_title", Quote: "无此引文"}}
		case "合成同时选择项目和主题":
			result["topic_candidate"] = modelTopic{Name: "园艺养护", Reason: "同一主题", Evidence: evidence}
		case "合成未引用的非字面标签":
			result["tag_candidates"] = []any{
				map[string]any{"name": "园艺养护"},
				map[string]any{"name": "不存在的标签", "evidence": []any{}},
			}
			modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 100, "completion_tokens": 30})
			return
		case "合成非法结构":
			modelReply(w, "stop", `{"title":"只有未闭合的内容"`, map[string]int{"prompt_tokens": 100, "completion_tokens": 30})
			return
		}
		result["project_candidates"] = []modelProject{project}
		modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 100, "completion_tokens": 30})
	})
	for _, tc := range []struct{ input, state, diagnosis string }{
		{"合成外账号候选", "partial", "web_archive_project_not_offered"},
		{"合成错误引文", "partial", "web_archive_invalid_project_evidence"},
		{"合成同时选择项目和主题", "partial", "web_archive_ambiguous_filing"},
		{"合成未引用的非字面标签", "partial", "web_archive_unsupported_tag"},
		{"合成非法结构", "failed", "web_archive_invalid_json"},
	} {
		t.Run(tc.input, func(t *testing.T) {
			id := uuid.NewString()
			ext.withHeaders("POST", "/extension/collections", map[string]any{
				"id": id, "manual_title": filingTitle, "selected_text": tc.input,
				"original_url": "https://example.test/synthetic-filing", "project_ids": []string{},
			}, uuid.NewString(), headers).want(t, 201)
			row := waitOrganization(t, owner.apiClient, id, "succeeded", "partial", "failed")
			org := row["organization"].(map[string]any)
			if stage := org["stages"].([]any)[0].(map[string]any); org["status"] != tc.state || stage["error_code"] != tc.diagnosis {
				t.Fatalf("unexpected outcome for unsafe response: %v", org)
			}
			if len(row["projects"].([]any)) != 0 || org["project_backfill_available"] == true {
				t.Fatal("an invalid or ambiguous result filed the note or offered a tag filing fallback")
			}
			if tc.state == "partial" {
				if tags := row["tags"].([]any); len(tags) != 1 || tags[0].(map[string]any)["path"] != "园艺养护" ||
					org["web_archive_recovery_available"] == true {
					t.Fatal("partial validation lost the independent tag or offered a paid retry")
				}
				if org["web_archive_status"] != nil {
					t.Fatal("incomplete filing must not advertise an outcome usable by older servers for backfill")
				}
				extensionError(t, owner.do("POST", "/collections/"+id+"/organization/web-archive/apply",
					map[string]any{"base_decision_version": row["decision_version"]}, uuid.NewString()), 409, "project_backfill_unavailable")
			} else if org["error_code"] != "invalid_model_output" || org["generated_title"] != nil || len(row["tags"].([]any)) != 0 {
				t.Fatal("a structurally invalid response was applied")
			}
			other.do("GET", "/collections/"+id, nil, "").want(t, 404)
		})
	}
	if calls.Load() != 5 {
		t.Fatalf("expected one provider call per explicit capture, got %d", calls.Load())
	}
}

func TestWebArchiveProjectReuseAndFilingThresholds(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	admin := imageTestAccount(t, app, base, "archive-reuse-budget")
	setImageTestBudget(admin, 1, 100_000, 90_000)
	owner := signedExportAccount(t, app, base, "archive-reuse-owner")
	useOrganizationConsent(t, owner.apiClient, extensionArchiveConsentVersion)
	ext := newClient(t, app, base)
	headers := extensionHeaders(t, exchangeTestExtension(ext, approveTestExtension(t, owner)))
	const longName = "北区实验温室自动灌溉设备改造跟踪"
	const unlisted = "新区实验温室自动灌溉设备投产记录"
	existing := projectForNote(t, owner.apiClient, longName)
	calibration := projectForNote(t, owner.apiClient, "传感校准")
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, r *http.Request) {
		input := readImageTextRequest(t, r)
		selection := input.Sources[0].Text
		evidence := []modelEvidence{{SourceID: "original_text", Quote: selection}}
		result := map[string]any{
			"title": "温室改造", "tag_candidates": []modelTag{{Name: "传感校准"}},
			"project_candidates": []modelProject{},
		}
		if selection == "低置信度建议" {
			result["project_candidates"] = []modelProject{{ID: existing, Reason: "主题相关", Confidence: .4, Evidence: evidence}}
		} else {
			result["topic_candidate"] = modelTopic{Name: selection, Reason: "与材料一致", Evidence: evidence}
		}
		modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 100, "completion_tokens": 50})
	})

	for _, tc := range []struct{ selection, wantID string }{
		{longName, existing},
		{unlisted, ""},
		{"低置信度建议", calibration},
	} {
		t.Run(tc.selection, func(t *testing.T) {
			id := uuid.NewString()
			ext.withHeaders("POST", "/extension/collections", map[string]any{
				"id": id, "manual_title": "温室传感校准", "selected_text": tc.selection,
				"original_url": "https://example.test/greenhouse", "project_ids": []string{},
			}, uuid.NewString(), headers).want(t, 201)
			row := waitOrganization(t, owner.apiClient, id, "succeeded", "partial", "failed")
			org, projects := row["organization"].(map[string]any), row["projects"].([]any)
			if tc.wantID == "" {
				stage := org["stages"].([]any)[0].(map[string]any)
				if org["status"] != "partial" || stage["error_code"] != "web_archive_invalid_topic_candidate" ||
					org["web_archive_status"] != nil || len(projects) != 0 || org["project_backfill_available"] == true {
					t.Fatal("an overlong new topic was accepted or enabled tag fallback")
				}
				return
			}
			if org["status"] != "succeeded" || org["web_archive_status"] != "linked" || len(projects) != 1 ||
				projects[0].(map[string]any)["project_id"] != tc.wantID {
				t.Fatalf("grounded filing did not reuse the expected project: %v", org)
			}
		})
	}
}

func TestWebArchiveStrictPromptUsesRequiredNullableFields(t *testing.T) {
	input := textInput{webArchive: true, tagConsent: true, createTags: true}
	route := AIRoute{Model: "synthetic", OutputMode: "json_schema", MaxOutputTokens: 500, MaxContextTokens: 32768}
	body, _, _, err := modelPayload(route, AIConfig{}, input)
	if err != nil {
		t.Fatal(err)
	}
	var request struct {
		Messages       []struct{ Content string }
		ResponseFormat struct {
			Schema struct {
				Value json.RawMessage `json:"schema"`
			} `json:"json_schema"`
		} `json:"response_format"`
	}
	if err := json.Unmarshal(body, &request); err != nil || len(request.Messages) != 2 {
		t.Fatal("the Worker did not construct a strict structured request")
	}
	prompt := request.Messages[0].Content
	if strings.Contains(prompt, "omit tag_id") || strings.Contains(prompt, "may omit summary") ||
		!strings.Contains(prompt, "set tag_id to null") {
		t.Fatal("the prompt conflicts with the required nullable structured fields")
	}
	schema, err := jsonschema.CompileString("https://example.test/archive-schema.json", string(request.ResponseFormat.Schema.Value))
	if err != nil {
		t.Fatal(err)
	}
	_, sample, found := strings.Cut(prompt, "No-match example: ")
	var noMatch map[string]any
	if !found || json.NewDecoder(strings.NewReader(sample)).Decode(&noMatch) != nil || schema.Validate(noMatch) != nil {
		t.Fatal("the no-match example did not satisfy the actual strict request schema")
	}
	phrases, ok := noMatch["search_phrases"].([]any)
	if !ok || len(phrases) == 0 {
		t.Fatal("the example omitted useful phrases despite having no project or tags")
	}
	delete(noMatch, "search_phrases")
	if schema.Validate(noMatch) == nil {
		t.Fatal("the strict mode accepted a missing required phrase field")
	}
	for _, phrases := range []string{`null`, `["花园维护","滴灌"]`} {
		var result any
		if err := json.Unmarshal([]byte(`{"title":"合成标题","summary":null,"tag_candidates":[{"name":"园艺养护","tag_id":null,"evidence":null}],"project_candidates":[],"topic_candidate":null,"search_phrases":`+phrases+`}`), &result); err != nil ||
			schema.Validate(result) != nil {
			t.Fatal("the actual request schema rejected the prompted nullable fields")
		}
	}
}
