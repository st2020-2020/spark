package backend

import (
	"testing"

	"github.com/google/uuid"
)

func TestCollectionAttachmentUploadIdentity(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "attachment-upload-owner")
	other := signedExportAccount(t, app, base, "attachment-upload-other")
	objects, _, storage := newUploadStorageFixture(t)
	app.Assets = storage

	// These uploads have identical filenames and bytes, but separate identities.
	first := confirmedImageTestUpload(t, app, owner.uid, objects)
	second := confirmedImageTestUpload(t, app, owner.uid, objects)
	confirmedImageTestUpload(t, app, owner.uid, objects) // Ready but unbound.
	foreign := confirmedImageTestUpload(t, app, other.uid, objects)
	other.do("POST", "/collections", collectionInputForUpload(uuid.NewString(), foreign), uuid.NewString()).want(t, 201)

	id := uuid.NewString()
	path := "/collections/" + id
	owner.do("POST", "/collections", collectionInput(id, "synthetic image note"), uuid.NewString()).want(t, 201)
	update := owner.do("PATCH", path, map[string]any{
		"base_content_version": 1, "upload_ids": []string{first, second},
	}, "").want(t, 200)
	for _, item := range update["attachments"].([]any) {
		if _, present := item.(map[string]any)["upload_id"]; present {
			t.Fatal("upload identity belongs to the fresh detail response")
		}
	}

	// Recover the bindings from a fresh detail read after saving.
	current := owner.do("GET", path, nil, "").want(t, 200)
	items := current["attachments"].([]any)
	if len(items) != 2 {
		t.Fatalf("got %d current attachments, want the two bound uploads", len(items))
	}
	a, b := items[0].(map[string]any), items[1].(map[string]any)
	if a["filename"] != b["filename"] || a["id"] == b["id"] {
		t.Fatal("fixture needs two different attachments with identical names")
	}
	if a["upload_id"] != first || b["upload_id"] != second || a["id"] == first || b["id"] == second {
		t.Fatal("detail did not map each attachment to its own upload")
	}
	for _, item := range []map[string]any{a, b} {
		for _, field := range []string{"object_key", "staging_key", "final_key", "provider_version", "url"} {
			if _, disclosed := item[field]; disclosed {
				t.Fatalf("attachment detail exposed %s", field)
			}
		}
	}
	extensionError(t, other.do("GET", path, nil, ""), 404, "not_found")
	extensionError(t, other.do("GET", "/uploads/"+first, nil, ""), 404, "not_found")
	extensionError(t, other.do("GET", "/attachments/"+a["id"].(string)+"/download", nil, ""), 404, "not_found")

	owner.do("PATCH", path, map[string]any{
		"base_content_version": 2, "attachment_ids": []any{b["id"]},
	}, "").want(t, 200)
	remaining := owner.do("GET", path, nil, "").want(t, 200)["attachments"].([]any)
	if len(remaining) != 1 || remaining[0].(map[string]any)["id"] != b["id"] ||
		remaining[0].(map[string]any)["upload_id"] != second {
		t.Fatal("detail still included the removed attachment or lost the remaining upload binding")
	}
}
