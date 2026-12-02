package backend

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/santhosh-tekuri/jsonschema/v5"
)

const (
	webArchiveFieldsDiscarded = "web_archive_fields_discarded"
	webArchiveSummaryLimit    = 96
	webArchiveReasonLimit     = 80
	webArchiveQuoteLimit      = 48
)

// Keep the first diagnostic in validation order. Callers supply fixed codes,
// so the persisted stage never contains a provider field name or value.
func (r *organizationResult) discardWebField(code string) {
	if r.validationCode == "" {
		r.validationCode = code
	}
}

func readWebArchiveFields(raw string) map[string]json.RawMessage {
	d := json.NewDecoder(strings.NewReader(raw))
	if opening, err := d.Token(); err != nil || opening != json.Delim('{') {
		return nil
	}
	fields := make(map[string]json.RawMessage)
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || fields[name] != nil {
			return nil
		}
		var field json.RawMessage
		if d.Decode(&field) != nil {
			return nil
		}
		fields[name] = field
	}
	if closing, err := d.Token(); err != nil || closing != json.Delim('}') {
		return nil
	}
	if _, err := d.Token(); err != io.EOF {
		return nil
	}
	return fields
}

func webArchiveCandidate(raw json.RawMessage) map[string]any {
	// Reuse the bounded duplicate-key check for each independent candidate.
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var fields map[string]any
	if skipImageJSON(d, 1) != nil || json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	return fields
}

func (w *TextWorker) validateWebArchiveResult(raw string, input textInput) (organizationResult, error) {
	invalid := func(code string) (organizationResult, error) {
		return organizationResult{validationCode: code}, errors.New("invalid_model_output")
	}
	fields := readWebArchiveFields(raw)
	if fields == nil {
		return invalid("web_archive_invalid_json")
	}
	for name := range fields {
		switch name {
		case "title", "summary", "tag_candidates", "project_candidates", "topic_candidate":
		default:
			return invalid("web_archive_unexpected_field")
		}
	}
	var title string
	if json.Unmarshal(fields["title"], &title) != nil || w.Schema.Properties["title"].Validate(title) != nil ||
		strings.TrimSpace(title) == "" || strings.ContainsRune(title, 0) {
		return invalid("web_archive_invalid_title")
	}
	var tags, projects []json.RawMessage
	if json.Unmarshal(fields["tag_candidates"], &tags) != nil || tags == nil ||
		json.Unmarshal(fields["project_candidates"], &projects) != nil || projects == nil {
		return invalid("web_archive_invalid_candidate_lists")
	}
	result := organizationResult{Title: title, Tags: []modelTag{}, Projects: []modelProject{}}
	if summary := fields["summary"]; summary != nil {
		if json.Unmarshal(summary, &result.Summary) != nil || utf8.RuneCountInString(result.Summary) > webArchiveSummaryLimit ||
			strings.ContainsRune(result.Summary, 0) {
			result.Summary = ""
			result.discardWebField("web_archive_invalid_summary")
		}
	}
	validEvidence := func(evidence []modelEvidence, _ bool) bool {
		if len(evidence) != 1 || strings.TrimSpace(evidence[0].Quote) == "" ||
			utf8.RuneCountInString(evidence[0].Quote) > webArchiveQuoteLimit {
			return false
		}
		e := evidence[0]
		return slices.ContainsFunc(input.Sources, func(src textSource) bool {
			return src.ID == e.SourceID && strings.Contains(src.Text, e.Quote) && strings.Contains(src.original, e.Quote)
		})
	}
	w.validateWebArchiveTags(&result, input, tags, validEvidence)
	w.validateWebArchiveFiling(&result, input, projects, fields["topic_candidate"], validEvidence)
	return result, nil
}

func (w *TextWorker) validateWebArchiveTags(result *organizationResult, input textInput, tags []json.RawMessage, validEvidence func([]modelEvidence, bool) bool) {
	schema := w.Schema.Properties["tag_candidates"]
	if len(tags) > schema.MaxItems || len(tags) > 0 && !input.tagConsent {
		result.discardWebField("web_archive_invalid_tag_list")
		return
	}
	schema = schema.Items.(*jsonschema.Schema)
	names := make(map[string]int)
	var accepted []modelTag
	for _, candidate := range tags {
		fields := webArchiveCandidate(candidate)
		if fields == nil {
			result.discardWebField("web_archive_invalid_tag_candidate")
			continue
		}
		if name, ok := fields["name"].(string); ok {
			names[tagKey(name)]++
		}
		if evidence, ok := fields["evidence"].([]any); ok && len(evidence) == 0 {
			fields["evidence"] = nil
		}
		var tag modelTag
		if schema.Validate(fields) != nil || json.Unmarshal(candidate, &tag) != nil {
			result.discardWebField("web_archive_invalid_tag_candidate")
			continue
		}
		if len(tag.Evidence) > 0 && !validEvidence(tag.Evidence, false) {
			result.discardWebField("web_archive_invalid_tag_evidence")
			continue
		}
		validated, valid := validateOrganizationTags(input, []modelTag{tag}, validEvidence)
		if !valid || len(validated) != 1 {
			result.discardWebField("web_archive_unsupported_tag")
			continue
		}
		accepted = append(accepted, validated[0])
	}
	for _, tag := range accepted {
		if names[tagKey(tag.Name)] > 1 {
			result.discardWebField("web_archive_duplicate_tag")
			continue
		}
		result.Tags = append(result.Tags, tag)
	}
}

func (w *TextWorker) validateWebArchiveFiling(result *organizationResult, input textInput, projects []json.RawMessage, rawTopic json.RawMessage, validEvidence func([]modelEvidence, bool) bool) {
	hasTopic := rawTopic != nil && string(rawTopic) != "null"
	if len(projects) > 1 || len(projects) == 1 && hasTopic {
		result.discardWebField("web_archive_ambiguous_filing")
		return
	}
	if len(projects) == 1 {
		raw := projects[0]
		fields := webArchiveCandidate(raw)
		schema := w.Schema.Properties["project_candidates"].Items.(*jsonschema.Schema)
		var project modelProject
		switch {
		case fields == nil || schema.Validate(fields) != nil || json.Unmarshal(raw, &project) != nil ||
			!validWebArchiveReason(project.Reason):
			result.discardWebField("web_archive_invalid_project_candidate")
		case !slices.ContainsFunc(input.Projects, func(candidate projectInput) bool { return candidate.ID == project.ID }):
			result.discardWebField("web_archive_project_not_offered")
		case !validEvidence(project.Evidence, false) || !substantiveWebEvidence(project.Evidence):
			result.discardWebField("web_archive_invalid_project_evidence")
		case project.Confidence < .75:
			result.discardWebField("web_archive_low_project_confidence")
		default:
			result.Projects = append(result.Projects, project)
		}
	}
	if hasTopic {
		fields := webArchiveCandidate(rawTopic)
		var topic modelTopic
		switch {
		case fields == nil || w.Schema.Properties["topic_candidate"].Validate(fields) != nil ||
			json.Unmarshal(rawTopic, &topic) != nil || !validWebArchiveReason(topic.Reason) ||
			utf8.RuneCountInString(topic.Name) > maxAutomaticTopicChars:
			result.discardWebField("web_archive_invalid_topic_candidate")
		case normalizeModelTopic(topic.Name) == "" || utf8.RuneCountInString(normalizeModelTopic(topic.Name)) > maxAutomaticTopicChars:
			result.discardWebField("web_archive_invalid_topic_candidate")
		case !validEvidence(topic.Evidence, false) || !substantiveWebEvidence(topic.Evidence):
			result.discardWebField("web_archive_invalid_topic_evidence")
		default:
			result.Topic = &topic
		}
	}
}

func validWebArchiveReason(reason string) bool {
	return strings.TrimSpace(reason) != "" && utf8.RuneCountInString(reason) <= webArchiveReasonLimit && !strings.ContainsRune(reason, 0)
}
