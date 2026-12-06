package backend

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v5"
)

func TestTextOrganizationRequestDisablesThinkingOnlyOnOfficialFlash(t *testing.T) {
	for _, tc := range []struct {
		name, endpoint, model string
		web, image, disable   bool
	}{
		{"official web archive", "https://api.deepseek.com/chat/completions", "deepseek-flash", true, false, true},
		{"ordinary text", "https://api.deepseek.com/chat/completions", "deepseek-flash", false, false, true},
		{"image-derived text", "https://api.deepseek.com/chat/completions", "deepseek-flash", false, true, true},
		{"ordinary gateway", "https://gateway.example.test/chat/completions", "deepseek-flash", false, false, false},
		{"official default port", "https://api.deepseek.com:443/v1/chat/completions", "deepseek-flash", false, false, true},
		{"other port", "https://api.deepseek.com:444/chat/completions", "deepseek-flash", false, false, false},
		{"other model", "https://api.deepseek.com/chat/completions", "deepseek-v4-pro", true, false, false},
		{"compatible gateway", "https://api.deepseek.com.example.test/chat/completions", "deepseek-flash", true, false, false},
		{"non-HTTPS", "http://api.deepseek.com/chat/completions", "deepseek-flash", true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			route := AIRoute{Endpoint: tc.endpoint, Model: tc.model, OutputMode: "json_object", MaxOutputTokens: 2048, MaxContextTokens: 32768}
			input := textInput{webArchive: tc.web, createTags: tc.web,
				Sources: []textSource{{ID: "original_text"}, {ID: "intent"}}}
			if tc.web {
				input.Sources = append(input.Sources, textSource{ID: "page_title", Text: "温室滴灌手册"})
			}
			if tc.image {
				input.imageArchiveConsent = true
				input.Sources = append(input.Sources, textSource{ID: "image_text:synthetic", Text: "温室滴灌手册",
					image: imageSourceRef{ExtractionID: "image-fixture", PolicyVersion: 1}})
				input.imageKeys = imageMaterialKeys(input.Sources)
			}
			payload, upper, _, err := modelPayload(route, AIConfig{}, input)
			if err != nil {
				t.Fatal(err)
			}
			var body struct {
				Thinking  *struct{ Type string }
				MaxTokens int `json:"max_tokens"`
				Messages  []struct{ Content string }
			}
			if err := json.Unmarshal(payload, &body); err != nil {
				t.Fatal(err)
			}
			if body.MaxTokens != 2048 || upper != int64(len(payload)+1024) || (body.Thinking != nil) != tc.disable ||
				tc.disable && body.Thinking.Type != "disabled" {
				t.Fatal("request changed the cap/accounting or used the wrong thinking policy")
			}
			prompt := body.Messages[0].Content
			compact := tc.web || tc.disable
			_, schemaText, ok := strings.Cut(prompt, "matching this schema: ")
			var schemaJSON json.RawMessage
			if !ok || json.NewDecoder(strings.NewReader(schemaText)).Decode(&schemaJSON) != nil {
				t.Fatal("request has no readable JSON result schema")
			}
			schema, err := jsonschema.CompileString("text-request.json", string(schemaJSON))
			if err != nil {
				t.Fatal(err)
			}
			result := map[string]any{"title": "温室巡查", "tag_candidates": []any{},
				"project_candidates": []any{map[string]any{"project_id": "223ba4e2-962a-4eaa-a1c1-e7b3f4a16ef9",
					"reason": "温室养护", "confidence": .9,
					"evidence": []any{
						map[string]any{"source_id": "original_text", "quote": "温室"},
						map[string]any{"source_id": "original_text", "quote": "滴灌"},
					}}}}
			if acceptsMultipleQuotes := schema.Validate(result) == nil; acceptsMultipleQuotes == compact {
				t.Fatal("request did not enforce the expected quote count")
			}
			_, exampleText, hasExample := strings.Cut(prompt, "No-match example: ")
			if hasExample != compact {
				t.Fatal("request did not supply a compact example at the expected endpoint")
			}
			if hasExample {
				var example any
				if json.NewDecoder(strings.NewReader(exampleText)).Decode(&example) != nil || schema.Validate(example) != nil {
					t.Fatal("request example does not satisfy its JSON schema")
				}
			}
		})
	}
}

func TestWebArchiveSettledRecovery(t *testing.T) {
	for _, scenario := range []struct {
		name, finish, content, runCode string
		ledgerCode                     *string
		legacy                         bool
	}{
		{"legacy provider format failure", "content_filter", "", "invalid_model_output", new("invalid_model_output"), true},
		{"diagnosed truncation", "length", `{"title":"not complete`, modelOutputTruncated, new(modelOutputTruncated), false},
		{"settled generation validation failure", "stop", `{"title":"","tag_candidates":[],"project_candidates":[]}`, "invalid_model_output", nil, false},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			app, base := testBackend(t)
			app.Organizer.Enabled = true
			admin := imageTestAccount(t, app, base, "web-recovery-budget")
			setImageTestBudget(admin, 1, 50_000, 25_000)
			owner := signedExportAccount(t, app, base, "web-recovery-owner")
			other := signedExportAccount(t, app, base, "web-recovery-other")
			owner.do("PATCH", "/me/preferences", map[string]any{"ai_enabled": true, "consent_version": extensionArchiveConsentVersion}, "").want(t, 200)
			ext := newClient(t, app, base)
			headers := extensionHeaders(t, exchangeTestExtension(ext, approveTestExtension(t, owner)))

			var calls atomic.Int32
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				input := readImageTextRequest(t, r)
				if len(input.Sources) != 3 || input.Sources[2].Text != "温室滴灌手册" {
					t.Error("model saw unexpected source material")
				}
				if calls.Add(1) == 1 {
					modelReply(w, scenario.finish, scenario.content, map[string]int{"prompt_tokens": 2048, "completion_tokens": 2048})
					return
				}
				modelReply(w, "stop", `{"title":"温室滴灌手册","tag_candidates":[],"project_candidates":[],"topic_candidate":{"name":"温室滴灌","reason":"同一主题","evidence":[{"source_id":"page_title","quote":"温室滴灌"}]}}`,
					map[string]int{"prompt_tokens": 101, "completion_tokens": 60})
			}))
			t.Cleanup(provider.Close)
			client := NewTextClient()
			t.Cleanup(client.Close)
			cfg := AIConfig{Version: "web-recovery-test", MaxAttempts: 3, TimeoutSeconds: 2, MaxInputChars: 1000,
				Routes: []AIRoute{{Name: "text", Endpoint: provider.URL + "/chat/completions", Model: "synthetic-text",
					OutputMode: "json_object", MaxOutputTokens: 2048, MaxContextTokens: 32768, InputPrice: 1_000_000, OutputPrice: 2_000_000}}}
			worker, err := StartTextWorker(t.Context(), app.Pool, cfg, app.Organizer.Trial, client)
			if err != nil {
				t.Fatal(err)
			}
			stopImageTestWorker(t, worker)

			id := uuid.NewString()
			path := "/collections/" + id
			ext.withHeaders("POST", "/extension/collections", map[string]any{
				"id": id, "original_url": "https://example.test/private-session-url", "manual_title": "温室滴灌手册", "project_ids": []string{},
			}, uuid.NewString(), headers).want(t, 201)
			row := waitOrganization(t, owner.apiClient, id, "failed")
			original := row["organization"].(map[string]any)["run_id"]
			if scenario.legacy {
				if _, err := app.Pool.Exec(t.Context(), `UPDATE organization_runs SET web_archive_decision_version=NULL WHERE user_id=$1 AND id=$2`, owner.uid, original); err != nil {
					t.Fatal(err)
				}
			}
			if row["organization"].(map[string]any)["error_code"] != scenario.runCode {
				t.Fatal("unexpected original failure status")
			}
			org := owner.do("GET", path+"/organization", nil, "").want(t, 200)
			if org["web_archive_recovery_available"] != true || org["web_archive_retry_available"] != false || calls.Load() != 1 {
				t.Fatal("read did not report the settled failure as eligible")
			}
			if scenario.ledgerCode == nil {
				stage := org["stages"].([]any)[0].(map[string]any)
				if stage["error_code"] != "web_archive_invalid_title" || stage["status"] != "failed" || org["generated_title"] != nil {
					t.Fatal("the failed generation did not keep its diagnostic without applying a title")
				}
			}
			for _, endpoint := range []string{"/organization", "/organization/web-archive"} {
				if run := owner.do("POST", path+endpoint, nil, uuid.NewString()).want(t, 202)["run_id"]; run != original {
					t.Fatal("an old client implicitly started a paid recovery")
				}
			}

			recoverPath := path + "/organization/web-archive/recover"
			req := map[string]any{"run_id": original, "base_decision_version": 1}
			other.do("POST", recoverPath, req, uuid.NewString()).want(t, 404)
			extensionError(t, owner.do("POST", recoverPath, map[string]any{"run_id": original, "base_decision_version": 2},
				uuid.NewString()), 409, "decision_conflict")
			setImageTestBudget(admin, 2, 0, 0)
			extensionError(t, owner.do("POST", recoverPath, req, uuid.NewString()), 429, "quota_exceeded")

			// Leave some quota, below the actual per-route dispatch reservation.
			// The API can register this intent, and the worker must block before sending.
			setImageTestBudget(admin, 3, 50_000, 6145)
			keys := []string{uuid.NewString(), uuid.NewString()}
			var submitted [2]apiResponse
			var group sync.WaitGroup
			for i, key := range keys {
				group.Go(func() { submitted[i] = owner.do("POST", recoverPath, req, key) })
			}
			group.Wait()
			var recovery, winningKey string
			for i, res := range submitted {
				if res.status == 202 {
					if recovery != "" {
						t.Fatal("two keys accepted the same recovery")
					}
					recovery, winningKey = res.want(t, 202)["run_id"].(string), keys[i]
					continue
				}
				extensionError(t, res, 409, "web_archive_recovery_unavailable")
			}
			if recovery == "" || recovery == original {
				t.Fatal("recovery did not get a separate run")
			}
			replay := owner.do("POST", recoverPath, req, winningKey)
			if replay.want(t, 202)["run_id"] != recovery || replay.header.Get("Idempotent-Replayed") != "true" {
				t.Fatal("network replay did not recover the original receipt")
			}
			blocked := waitOrganization(t, owner.apiClient, id, "blocked")["organization"].(map[string]any)
			if blocked["error_code"] != "quota_exceeded" || blocked["web_archive_recovery_available"] != true ||
				blocked["web_archive_retry_available"] != false || calls.Load() != 1 {
				t.Fatal("zero-dispatch recovery did not stay explicitly recoverable")
			}
			setImageTestBudget(admin, 4, 50_000, 25_000)
			requeue := map[string]any{"run_id": recovery, "base_decision_version": 1}
			key := uuid.NewString()
			if row := owner.do("POST", recoverPath, requeue, key).want(t, 202); row["run_id"] != recovery {
				t.Fatal("budget retry created a different run")
			}
			owner.do("POST", recoverPath, requeue, key).want(t, 202)
			filed := waitOrganization(t, owner.apiClient, id, "succeeded")
			project := filed["projects"].([]any)[0].(map[string]any)
			if project["decision"] != "auto" || project["name"] != "温室滴灌" ||
				filed["organization"].(map[string]any)["web_archive_recovery_available"] == true {
				t.Fatal("confirmed recovery did not file the note or offer only one recovery")
			}
			items := owner.do("GET", "/collections?project_id="+project["project_id"].(string), nil, "").want(t, 200)["items"].([]any)
			if len(items) != 1 || items[0].(map[string]any)["id"] != id {
				t.Fatal("the project did not contain the recovered collection")
			}
			owner.do("POST", recoverPath, requeue, uuid.NewString()).want(t, 409)
			var originalCount, recoveryCount int
			err = app.Pool.QueryRow(t.Context(), `SELECT
				count(*) FILTER (WHERE run_id=$2 AND state='settled' AND error_code IS NOT DISTINCT FROM $4::text AND actual_units=6144),
				count(*) FILTER (WHERE run_id=$3 AND state='settled' AND error_code IS NULL AND actual_units=221)
				FROM usage_reservations WHERE user_id=$1`, owner.uid, original, recovery, scenario.ledgerCode).Scan(&originalCount, &recoveryCount)
			if err != nil || originalCount != 1 || recoveryCount != 1 || calls.Load() != 2 {
				t.Fatalf("expected exactly two independent settlements: %d,%d calls=%d err=%v", originalCount, recoveryCount, calls.Load(), err)
			}
		})
	}
}

func TestWebArchiveRecoveryDistinguishesUnsentUnknownAndManualDecisions(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "web-recovery-protected")
	admin := imageTestAccount(t, app, base, "web-recovery-guard-budget")
	setImageTestBudget(admin, 1, 50_000, 25_000)
	owner.do("PATCH", "/me/preferences", map[string]any{"ai_enabled": true, "consent_version": extensionArchiveConsentVersion}, "").want(t, 200)
	// Save as ordinary Web notes, then explicitly request the webpage variant.
	id, ordinaryID := uuid.NewString(), uuid.NewString()
	for _, id := range []string{id, ordinaryID} {
		body := collectionInput(id, "温室滴灌周记")
		body["original_url"] = "https://example.test/synthetic"
		owner.do("POST", "/collections", body, uuid.NewString()).want(t, 201)
	}
	app.Organizer.Enabled = true
	path := "/collections/" + id + "/organization"
	ordinaryPath := "/collections/" + ordinaryID + "/organization"
	run := owner.do("POST", path+"/web-archive", nil, uuid.NewString()).want(t, 202)["run_id"].(string)
	ordinary := owner.do("POST", ordinaryPath, nil, uuid.NewString()).want(t, 202)["run_id"]
	ctx := t.Context()
	if _, err := app.Pool.Exec(ctx, `UPDATE organization_runs SET status='failed',error_code='queue_expired'
		WHERE user_id=$1 AND id IN ($2,$3)`, owner.uid, run, ordinary); err != nil {
		t.Fatal(err)
	}
	if got := owner.do("GET", path, nil, "").want(t, 200); got["web_archive_retry_available"] != true ||
		got["web_archive_recovery_available"] == true {
		t.Fatal("unsent archive should offer only the ordinary retry")
	}
	if got := owner.do("GET", ordinaryPath, nil, "").want(t, 200); got["web_archive_retry_available"] != nil {
		t.Fatal("ordinary organization response exposed a web archive discriminator")
	}
	if _, err := app.Pool.Exec(ctx, `UPDATE organization_runs SET error_code=$3,attempts=1 WHERE user_id=$1 AND id=$2`,
		owner.uid, run, modelOutputTruncated); err != nil {
		t.Fatal(err)
	}
	if _, err := app.Pool.Exec(ctx, `INSERT INTO usage_reservations
		(id,user_id,run_id,attempt_no,budget_day,route,config_version,model,reserved_units,state,error_code)
		VALUES($1,$2,$3,1,current_date,'synthetic','synthetic','synthetic',10,'uncertain',$4)`, uuid.New(), owner.uid, run, modelOutputTruncated); err != nil {
		t.Fatal(err)
	}
	if got := owner.do("GET", path, nil, "").want(t, 200); got["web_archive_recovery_available"] == true ||
		got["web_archive_retry_available"] != false {
		t.Fatal("unknown usage exposed a retry")
	}
	req := map[string]any{"run_id": run, "base_decision_version": 1}
	recoverPath := path + "/web-archive/recover"
	extensionError(t, owner.do("POST", recoverPath, req, uuid.NewString()), 409, "web_archive_recovery_unavailable")
	if returned := owner.do("POST", path, nil, uuid.NewString()).want(t, 202)["run_id"]; returned != run {
		t.Fatal("ordinary restart bypassed archive confirmation for a Web-created note")
	}
	if _, err := app.Pool.Exec(ctx, `UPDATE usage_reservations SET state='settled',input_tokens=100,output_tokens=20,actual_units=10
		WHERE user_id=$1 AND run_id=$2`, owner.uid, run); err != nil {
		t.Fatal(err)
	}
	if got := owner.do("GET", path, nil, "").want(t, 200); got["web_archive_recovery_available"] != true {
		t.Fatal("settled control was not eligible")
	}
	project := projectForNote(t, owner.apiClient, "试验水培")
	for i, action := range []string{"include", "reset"} {
		owner.do("PATCH", "/collections/"+id+"/projects", map[string]any{
			"base_decision_version": i + 1, "operations": []any{map[string]string{"id": project, "action": action}},
		}, "").want(t, 200)
	}
	req["base_decision_version"] = 3
	extensionError(t, owner.do("POST", recoverPath, req, uuid.NewString()), 409, "web_archive_recovery_unavailable")
	owner.do("PUT", "/collections/"+id+"/ai-exclusion", map[string]bool{"excluded": true}, "").want(t, 200)
	extensionError(t, owner.do("POST", recoverPath, req, uuid.NewString()), 403, "ai_excluded")
	owner.do("PUT", "/collections/"+id+"/ai-exclusion", map[string]bool{"excluded": false}, "").want(t, 200)
	owner.do("PATCH", "/me/preferences", map[string]any{"ai_enabled": true, "consent_version": textTagConsentVersion}, "").want(t, 200)
	extensionError(t, owner.do("POST", recoverPath, req, uuid.NewString()), 403, "web_archive_consent_required")
}
