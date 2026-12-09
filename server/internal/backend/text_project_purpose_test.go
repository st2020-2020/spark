package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
)

func TestTextProjectCandidatesUseManualTitleOnlyForLocalSelection(t *testing.T) {
	app, base := testBackend(t)
	owner := imageTestAccount(t, app, base, "project-purpose-owner")
	other := imageTestAccount(t, app, base, "project-purpose-other")
	setImageTestBudget(owner, 1, 100_000, 100_000)
	useOrganizationConsent(t, owner, textImageTagsConsentVersion)
	app.Organizer.Enabled = false

	project := owner.do("POST", "/projects", map[string]any{
		"name": "滤网手册", "description": "收录可重复执行的过滤设备维护检查单。",
		"focus_points": []string{"定期保养", "制作清洁检查单"},
	}, uuid.NewString()).want(t, 201)["id"].(string)
	for i := range 21 {
		projectForNote(t, owner, fmt.Sprintf("后建合成项目%02d", i))
	}
	rejected := projectForNote(t, owner, "事件观察")
	foreign := projectForNote(t, other, "他人设备资料")
	const privateTitleText = "仅本地标题标记"
	const title = "滤网手册 · 事件观察 · 他人设备资料 · " + privateTitleText
	owner.do("POST", "/tags", map[string]any{"name": privateTitleText}, uuid.NewString()).want(t, 201)
	cases := []struct {
		note, intent, quote, want string
	}{
		{"断开总电源后取出滤网，用清水冲洗并晾干再装回。", "方便以后按这套步骤维护设备", "用清水冲洗并晾干再装回", "suggested"},
		{"昨天看见滤网上有湿污，当天最后一次检查时设备仍停着。", "留下这次现场情况", "", ""},
		{"检查滤网并记录本次设备读数。", "留下检查记录", privateTitleText, ""},
	}
	var ids []string
	for _, tc := range cases {
		id := uuid.NewString()
		body := collectionInput(id, tc.note)
		body["manual_title"], body["intent"] = title, tc.intent
		owner.do("POST", "/collections", body, uuid.NewString()).want(t, 201)
		owner.do("PATCH", "/collections/"+id+"/projects", map[string]any{
			"base_decision_version": 1, "operations": []any{map[string]string{"id": rejected, "action": "exclude"}},
		}, "").want(t, 200)
		ids = append(ids, id)
	}
	app.Organizer.Enabled = true

	var calls atomic.Int32
	startTopicTagWorker(t, app, "json_object", func(w http.ResponseWriter, r *http.Request) {
		i := int(calls.Add(1)) - 1
		if i >= len(cases) {
			t.Error("unexpected repeat call for the same material")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var body struct{ Messages []struct{ Content string } }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Messages) != 2 {
			t.Error("invalid text organization request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var input textInput
		if err := json.Unmarshal([]byte(body.Messages[1].Content), &input); err != nil {
			t.Error("invalid organization input")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if len(input.Sources) != 2 || input.Sources[0].ID != "original_text" || input.Sources[0].Text != cases[i].note ||
			input.Sources[1].ID != "intent" || input.Sources[1].Text != cases[i].intent ||
			strings.Contains(body.Messages[0].Content, privateTitleText) || strings.Contains(body.Messages[1].Content, privateTitleText) {
			t.Error("the manual title leaked into sources, evidence or the offered tag list")
		}

		offered := false
		for _, p := range input.Projects {
			switch p.ID {
			case rejected, foreign:
				t.Error("an unavailable project was sent to the provider")
			case project:
				offered = p.Description == "收录可重复执行的过滤设备维护检查单。" && len(p.Focus) == 2
			}
		}
		if len(input.Projects) != 20 || !offered {
			t.Error("the older matching project did not reach the 20-item shortlist with its purpose")
		}
		result := organizationResult{Title: "合成滤网记录", Tags: []modelTag{}, Projects: []modelProject{}}
		if quote := cases[i].quote; offered && quote != "" {
			result.Projects = append(result.Projects, modelProject{ID: project, Reason: "可供下次照办", Confidence: .95,
				Evidence: []modelEvidence{{SourceID: "original_text", Quote: quote}}})
		}
		modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 100, "completion_tokens": 40})
	})

	for i, id := range ids {
		owner.do("POST", "/collections/"+id+"/organization", nil, uuid.NewString()).want(t, 202)
		row := waitOrganization(t, owner, id, "succeeded", "partial", "failed")
		org := row["organization"].(map[string]any)
		wantCount := 1
		if cases[i].want == "suggested" {
			wantCount++
		}
		projects := row["projects"].([]any)
		if row["manual_title"] != title || len(projects) != wantCount {
			t.Fatalf("case %d: unexpected writeback for the fixture result: %v", i, projects)
		}
		for _, raw := range projects {
			p := raw.(map[string]any)
			if p["project_id"] == rejected && p["decision"] == "rejected" ||
				p["project_id"] == project && cases[i].want == "suggested" && p["decision"] == "suggested" {
				continue
			}
			t.Fatalf("case %d: unexpected filing decision: %v", i, p)
		}
		if i == 2 && (org["status"] != "partial" ||
			org["stages"].([]any)[0].(map[string]any)["error_code"] != "organization_invalid_project_evidence") {
			t.Fatal("an unsupported quote did not produce the expected evidence rejection")
		}
		if i != 2 && org["status"] != "succeeded" {
			t.Fatal("the supported suggestion or empty result was not saved")
		}
		requireTextPromptVersion(t, app, org["run_id"].(string), "text-v2+phrases-v1")
	}
	if calls.Load() != int32(len(cases)) {
		t.Fatal("the worker did not make one call per explicit request")
	}
}

func requireTextPromptVersion(t *testing.T, app *Server, runID, want string) {
	t.Helper()
	var version string
	if err := app.Pool.QueryRow(t.Context(), `SELECT prompt_version FROM organization_runs WHERE id=$1`, runID).Scan(&version); err != nil || version != want {
		t.Fatalf("unexpected prompt version: %q, wanted %q (%v)", version, want, err)
	}
}
