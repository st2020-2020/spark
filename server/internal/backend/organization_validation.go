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
	webArchiveFieldsDiscarded   = "web_archive_fields_discarded"
	organizationFieldsDiscarded = "organization_fields_discarded"
)

// Keep the first diagnostic in validation order. Callers supply fixed codes.
func (r *organizationResult) discardField(issue string) {
	if r.validationIssue == "" {
		r.validationIssue = issue
	}
}

func (i textInput) resultDiagnostic(issue string) string {
	if i.webArchive {
		return "web_archive_" + issue
	}
	return "organization_" + issue
}

func knownOrganizationField(name string) bool {
	switch name {
	case "title", "summary", "tag_candidates", "project_candidates", "topic_candidate", "search_phrases":
		return true
	default:
		return false
	}
}

// Recognize only ASCII case variants of known top-level keys. Collisions are
// checked after normalization, so the sender cannot give a field two meanings.
func organizationFieldName(name string) string {
	for i := range len(name) {
		if name[i] >= utf8.RuneSelf {
			return name
		}
	}
	if lower := strings.ToLower(name); knownOrganizationField(lower) {
		return lower
	}
	return name
}

func readOrganizationFields(raw string, foldKnownKeys bool) map[string]json.RawMessage {
	d := json.NewDecoder(strings.NewReader(raw))
	if opening, err := d.Token(); err != nil || opening != json.Delim('{') {
		return nil
	}
	fields := make(map[string]json.RawMessage)
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok {
			return nil
		}
		if foldKnownKeys {
			name = organizationFieldName(name)
		}
		if fields[name] != nil {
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

func organizationCandidate(raw json.RawMessage) map[string]any {
	// Check nesting and duplicate keys before validating an independent candidate.
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var fields map[string]any
	if skipImageJSON(d, 1) != nil || json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	return fields
}

func organizationText(raw json.RawMessage, schema *jsonschema.Schema) (string, bool) {
	if raw == nil {
		return "", true
	}
	var text string
	if json.Unmarshal(raw, &text) != nil || schema.Validate(text) != nil || strings.ContainsRune(text, 0) {
		return "", false
	}
	return text, true
}

func organizationCandidateList(raw json.RawMessage) ([]json.RawMessage, bool) {
	if raw == nil {
		return nil, true
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return nil, false
	}
	return items, true
}

func (w *TextWorker) validateResult(raw string, input textInput) (organizationResult, error) {
	invalid := func(issue string) (organizationResult, error) {
		return organizationResult{validationIssue: issue}, errors.New("invalid_model_output")
	}
	fields := readOrganizationFields(raw, !input.webArchive)
	if fields == nil || !input.webArchive && !utf8.ValidString(raw) {
		return invalid("invalid_json")
	}
	result := organizationResult{Tags: []modelTag{}, Projects: []modelProject{}}
	for name := range fields {
		if !knownOrganizationField(name) {
			if input.webArchive {
				return invalid("unexpected_field")
			}
			result.discardField("unexpected_field")
		}
	}
	title, titleOK := organizationText(fields["title"], w.Schema.Properties["title"])
	if !titleOK || strings.TrimSpace(title) == "" {
		if input.webArchive {
			return invalid("invalid_title")
		}
		result.discardField("invalid_title")
	} else {
		result.Title = title
	}
	tags, tagsOK := organizationCandidateList(fields["tag_candidates"])
	projects, projectsOK := organizationCandidateList(fields["project_candidates"])
	if input.webArchive && (tags == nil || projects == nil || !tagsOK || !projectsOK) {
		return invalid("invalid_candidate_lists")
	}
	if summary, ok := organizationText(fields["summary"], w.Schema.Properties["summary"]); ok {
		result.Summary = summary
	} else {
		result.discardField("invalid_summary")
	}
	// A normal text result must contain usable text before it may change
	// any associations. Never synthesize content from a malformed response.
	if result.Title == "" && strings.TrimSpace(result.Summary) == "" {
		return invalid(result.validationIssue)
	}

	validEvidence := evidenceValidator(input)
	if tagsOK {
		w.validateOrganizationTagCandidates(&result, input, tags, validEvidence)
	} else {
		result.discardField("invalid_tag_list")
	}
	var validProjects bool
	if projectsOK {
		validProjects = w.validateOrganizationFiling(&result, input, projects, fields["topic_candidate"], validEvidence)
	} else {
		result.discardField("invalid_project_list")
	}
	// Phrases only help search. Bad entries are dropped without a diagnostic,
	// so they never change the organization status or the other fields.
	result.SearchPhrases = searchPhrases(fields["search_phrases"], result.Title, result.Tags)
	// In ordinary responses omitted/null lists are not decisions. Explicit []
	// is a decision; a nonempty list must supply at least one verified candidate.
	result.replaceTags = input.webArchive || tags != nil && (len(tags) == 0 || len(result.Tags) != 0)
	result.replaceSuggestions = input.webArchive || projects != nil && validProjects
	return result, nil
}

func (w *TextWorker) validateOrganizationTagCandidates(result *organizationResult, input textInput, tags []json.RawMessage, validEvidence func([]modelEvidence, bool) bool) {
	schema := w.Schema.Properties["tag_candidates"]
	if len(tags) > schema.MaxItems || len(tags) > 0 && !input.tagConsent {
		result.discardField("invalid_tag_list")
		return
	}
	schema = schema.Items.(*jsonschema.Schema)
	names := make(map[string]int)
	var accepted []modelTag
	for _, candidate := range tags {
		fields := organizationCandidate(candidate)
		if fields == nil {
			result.discardField("invalid_tag_candidate")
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
			result.discardField("invalid_tag_candidate")
			continue
		}
		if !input.webArchive && !input.createTags && tag.ID == "" {
			// The older consent only permits existing names/IDs.
			continue
		}
		if len(tag.Evidence) > 0 && !validEvidence(tag.Evidence, false) {
			result.discardField("invalid_tag_evidence")
			continue
		}
		validated, valid := validateOrganizationTags(input, []modelTag{tag}, validEvidence)
		if !valid || len(validated) != 1 {
			result.discardField("unsupported_tag")
			continue
		}
		accepted = append(accepted, validated[0])
	}
	for _, tag := range accepted {
		if names[tagKey(tag.Name)] > 1 {
			result.discardField("duplicate_tag")
			continue
		}
		result.Tags = append(result.Tags, tag)
	}
}

func (w *TextWorker) validateOrganizationFiling(result *organizationResult, input textInput, projects []json.RawMessage, rawTopic json.RawMessage, validEvidence func([]modelEvidence, bool) bool) bool {
	hasTopic := rawTopic != nil && string(rawTopic) != "null"
	if len(projects) > 1 || len(projects) == 1 && hasTopic && input.archivesProject() {
		result.discardField("ambiguous_filing")
		return false
	}
	if len(projects) == 1 {
		raw := projects[0]
		fields := organizationCandidate(raw)
		schema := w.Schema.Properties["project_candidates"].Items.(*jsonschema.Schema)
		var project modelProject
		switch {
		case fields == nil || schema.Validate(fields) != nil || json.Unmarshal(raw, &project) != nil ||
			!validOrganizationReason(project.Reason):
			result.discardField("invalid_project_candidate")
			return false
		case !slices.ContainsFunc(input.Projects, func(candidate projectInput) bool { return candidate.ID == project.ID }):
			result.discardField("project_not_offered")
			return false
		case !validEvidence(project.Evidence, input.archivesImage()):
			result.discardField("invalid_project_evidence")
			return false
		case !input.webArchive || project.Confidence >= .75 && substantiveWebEvidence(project.Evidence):
			result.Projects = append(result.Projects, project)
		}
	}
	if hasTopic {
		fields := organizationCandidate(rawTopic)
		var topic modelTopic
		switch {
		case !input.archivesProject() || fields == nil || w.Schema.Properties["topic_candidate"].Validate(fields) != nil ||
			json.Unmarshal(rawTopic, &topic) != nil || !validOrganizationReason(topic.Reason) ||
			normalizeModelTopic(topic.Name) == "":
			result.rejectedTopic = !input.webArchive
			result.discardField("invalid_topic_candidate")
		case !validEvidence(topic.Evidence, input.archivesImage()) || input.webArchive && !substantiveWebEvidence(topic.Evidence):
			result.rejectedTopic = !input.webArchive
			result.discardField("invalid_topic_evidence")
		default:
			result.Topic = &topic
		}
	}
	return true
}

func validOrganizationReason(reason string) bool {
	return strings.TrimSpace(reason) != "" && !strings.ContainsRune(reason, 0)
}
