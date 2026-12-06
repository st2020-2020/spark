package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
)

func TestOfficialFlashTextOrganizationAndSettledTruncationRetry(t *testing.T) {
	app, base := testBackend(t)
	app.Organizer.Enabled = true
	admin := imageTestAccount(t, app, base, "text-truncation-budget")
	setImageTestBudget(admin, 1, 100_000, 100_000)
	owner := signedExportAccount(t, app, base, "text-truncation-owner")
	useOrganizationConsent(t, owner.apiClient, "spark-ai-v1")
	project := projectForNote(t, owner.apiClient, "温室养护")

	valid := organizationResult{
		Title: "温室的滴灌计划", Summary: "检查传感器与接头。",
		Tags: []modelTag{},
		Projects: []modelProject{{
			ID: project, Reason: "同一维护主题", Confidence: .9,
			Evidence: []modelEvidence{{SourceID: "original_text", Quote: "温室滴灌"}},
		}},
	}
	truncated := valid
	truncated.Title = "不应显示的截断标题"
	legacy := valid
	legacy.Summary = strings.Repeat("已核对滴灌维护。", 13)
	legacyProject := valid.Projects[0]
	legacyProject.Evidence = []modelEvidence{
		{SourceID: "original_text", Quote: "温室滴灌"},
		{SourceID: "original_text", Quote: "传感器"},
	}
	legacy.Projects = []modelProject{legacyProject}
	var calls atomic.Int32
	provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Model          string
			MaxTokens      int `json:"max_tokens"`
			Thinking       struct{ Type string }
			ResponseFormat struct{ Type string } `json:"response_format"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode test provider request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Method != http.MethodPost || r.Host != "api.deepseek.com" || r.URL.Path != "/chat/completions" ||
			request.Model != "deepseek-flash" || request.MaxTokens != 2048 || request.ResponseFormat.Type != "json_object" {
			t.Error("unexpected official Flash request or output budget")
		}
		// The official contract defaults to thinking. Simulate a full output
		// budget there, and force one length termination even in non-thinking mode.
		attempt := calls.Add(1)
		if request.Thinking.Type != "disabled" || attempt == 2 {
			modelReply(w, "length", string(jsonBytes(truncated)), map[string]int{"prompt_tokens": 1470, "completion_tokens": 2048})
			return
		}
		result := valid
		if attempt == 3 {
			result = legacy
		}
		modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 1470, "completion_tokens": 128})
	}))
	t.Cleanup(provider.Close)
	httpClient := provider.Client()
	transport := httpClient.Transport.(*http.Transport)
	transport.TLSClientConfig.ServerName = provider.Listener.Addr().(*net.TCPAddr).IP.String()
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "api.deepseek.com:443" {
			return nil, fmt.Errorf("unexpected test model destination")
		}
		return (&net.Dialer{}).DialContext(ctx, network, provider.Listener.Addr().String())
	}
	client := &CompatibleTextClient{HTTP: httpClient}
	cfg := AIConfig{Version: "test-flash-truncation", MaxAttempts: 2, TimeoutSeconds: 3, MaxInputChars: 5000,
		Routes: []AIRoute{{Name: "text", Endpoint: "https://api.deepseek.com/chat/completions", Model: "deepseek-flash",
			OutputMode: "json_object", MaxOutputTokens: 2048, MaxContextTokens: 32768, InputPrice: 2_000_000, OutputPrice: 8_000_000}}}
	worker, err := StartTextWorker(t.Context(), app.Pool, cfg, app.Organizer.Trial, client)
	if err != nil {
		t.Fatal(err)
	}
	stopImageTestWorker(t, worker)

	save := func() string {
		id := uuid.NewString()
		owner.do("POST", "/collections", collectionInput(id, "温室滴灌维护记录\n检查传感器与接头"), uuid.NewString()).want(t, 201)
		return id
	}
	row := waitOrganization(t, owner.apiClient, save(), "succeeded", "failed")
	if org := row["organization"].(map[string]any); org["status"] != "succeeded" || org["generated_title"] != valid.Title {
		t.Fatalf("plain text did not complete with the configured Flash output budget: %v", org)
	}

	id := save()
	path := "/collections/" + id + "/organization"
	failed := waitOrganization(t, owner.apiClient, id, "succeeded", "failed")
	original := failed["organization"].(map[string]any)
	if original["status"] != "failed" || original["error_code"] != modelOutputTruncated ||
		original["generated_title"] != nil || original["summary"] != nil || len(failed["projects"].([]any)) != 0 {
		t.Fatalf("length termination applied a candidate or lost its diagnosis: %v", original)
	}
	if got := owner.do("GET", path, nil, "").want(t, 200); got["run_id"] != original["run_id"] || calls.Load() != 2 {
		t.Fatal("reading the settled failure retried the model")
	}

	key := uuid.NewString()
	retry := owner.do("POST", path, nil, key).want(t, 202)
	if retry["run_id"] == original["run_id"] {
		t.Fatal("explicit retry did not get a separate run")
	}
	recovered := waitOrganization(t, owner.apiClient, id, "succeeded", "failed")
	if org := recovered["organization"].(map[string]any); org["status"] != "succeeded" ||
		org["summary"] != legacy.Summary || len(recovered["projects"].([]any)) != 1 {
		t.Fatal("the compact request narrowed validation of an existing supported response")
	}
	replay := owner.do("POST", path, nil, key)
	if replay.want(t, 202)["run_id"] != retry["run_id"] || replay.header.Get("Idempotent-Replayed") != "true" || calls.Load() != 3 {
		t.Fatal("replaying the retry key dispatched another call")
	}
	var attempts, truncationBills, retryBills int
	err = app.Pool.QueryRow(t.Context(), `SELECT count(*),
		count(*) FILTER (WHERE run_id=$2 AND state='settled' AND error_code=$4 AND input_tokens=1470 AND output_tokens=2048 AND actual_units=19324),
		count(*) FILTER (WHERE run_id=$3 AND state='settled' AND error_code IS NULL AND input_tokens=1470 AND output_tokens=128 AND actual_units=3964)
		FROM usage_reservations WHERE user_id=$1 AND run_id IN ($2,$3)`,
		owner.uid, original["run_id"], retry["run_id"], modelOutputTruncated).Scan(&attempts, &truncationBills, &retryBills)
	if err != nil || attempts != 2 || truncationBills != 1 || retryBills != 1 {
		t.Fatalf("expected distinct, settled bills for the original and explicit retry: %d/%d/%d, %v", attempts, truncationBills, retryBills, err)
	}
}

func TestImageDerivedTextTruncationOnlyRetriesSettledRun(t *testing.T) {
	for _, tc := range []struct {
		name, ledger string
		usage        map[string]int
	}{
		{"settled", "settled", map[string]int{"prompt_tokens": 100, "completion_tokens": 500}},
		{"unknown usage", "uncertain", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app, base := testBackend(t)
			owner, uid, objects, storage := setupImageOrganization(t, app, base)
			enableImageArchiving(t, owner)
			var textCalls, imageCalls atomic.Int32
			startNoteImageWorker(t, app, storage, &imageCalls, `{"text":"合成编号731","description":"合成温室设备记录"}`)
			startImageTextOrganization(t, app, func(w http.ResponseWriter, r *http.Request) {
				result := topicFromImage(t, r, "温室养护")
				if textCalls.Add(1) == 1 {
					modelReply(w, "length", string(jsonBytes(result)), tc.usage)
					return
				}
				modelReply(w, "stop", string(jsonBytes(result)), map[string]int{"prompt_tokens": 100, "completion_tokens": 40})
			})
			saved := saveOrganizationImage(t, app, owner, uid, objects, "")
			id := saved["id"].(string)
			path := "/collections/" + id + "/organization"
			row := waitOrganization(t, owner, id, "failed", "succeeded")
			org := row["organization"].(map[string]any)
			if org["status"] != "failed" || org["error_code"] != modelOutputTruncated || len(row["projects"].([]any)) != 0 {
				t.Fatalf("image-derived text truncation did not stay unapplied: %v", org)
			}
			first := org["run_id"]
			var ledger string
			if err := app.Pool.QueryRow(t.Context(), `SELECT state FROM usage_reservations WHERE user_id=$1 AND run_id=$2`,
				uid, first).Scan(&ledger); err != nil || ledger != tc.ledger {
				t.Fatalf("unexpected first text accounting state: %q (%v)", ledger, err)
			}

			key := uuid.NewString()
			retry := owner.do("POST", path, nil, key).want(t, 202)["run_id"]
			wantTextCalls := int32(1)
			if tc.ledger == "settled" {
				if retry == first {
					t.Fatal("explicit retry reused an already settled image-derived text truncation")
				}
				wantTextCalls = 2
				filed := waitOrganization(t, owner, id, "succeeded", "failed")
				if current := filed["organization"].(map[string]any); current["run_id"] != retry ||
					current["image_archive_status"] != "created" || len(filed["projects"].([]any)) != 1 {
					t.Fatal("explicit retry did not use the existing image material to finish")
				}
				attachment := saved["attachments"].([]any)[0].(map[string]any)["id"].(string)
				if textBills, imageBills := imageOrganizationUsage(t, app, uid, retry.(string), attachment); textBills != 1 || imageBills != 1 {
					t.Fatalf("expected one new text bill and the single original image bill: %d/%d", textBills, imageBills)
				}
			} else if retry != first {
				t.Fatal("unknown text usage opened another paid run")
			}

			replay := owner.do("POST", path, nil, key)
			if replay.want(t, 202)["run_id"] != retry || replay.header.Get("Idempotent-Replayed") != "true" {
				t.Fatal("same-key retry did not replay its original response")
			}
			if got := owner.do("POST", path, nil, uuid.NewString()).want(t, 202); got["run_id"] != retry ||
				textCalls.Load() != wantTextCalls || imageCalls.Load() != 1 {
				t.Fatal("the completed or uncertain run did not deduplicate the same authorized image material")
			}
		})
	}
}
