package backend

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

// Search phrases are short wordings a person might later type to find a
// note. The model writes them during organization; search matches them
// literally after every original field (see docs/releases/v0.18.md).
const (
	maxSearchPhrases     = 12
	minSearchPhraseRunes = 2
	maxSearchPhraseRunes = 24
	// A Chinese query usually arrives as one term without spaces. A phrase
	// contained in that term also matches, but only from this length, so
	// two-character phrases cannot match unrelated sentences.
	minReversePhraseRunes = 3
)

// Recorded on each run so results can be traced to the prompt that made them.
const searchPhrasesPromptSuffix = "+phrases-v1"

const searchPhrasesPrompt = ` Also return search_phrases: up to 12 short phrases (2–24 characters each, not sentences) a person might later type to find this material, such as synonyms, broader subjects, everyday wording and common Chinese or English equivalents. Base them only on the sources. Do not repeat the title or tag names, and avoid words that fit almost any note, such as 资料, 笔记 or 学习. Write useful phrases even when no project or tag fits. Use [] when no useful phrase applies.`

// searchPhrases keeps the usable entries from an untrusted model field. It
// never fails: anything malformed is dropped and the rest of the result stands.
func searchPhrases(raw json.RawMessage, title string, tags []modelTag) []string {
	out := []string{}
	var items []json.RawMessage
	if raw == nil || json.Unmarshal(raw, &items) != nil {
		return out
	}
	seen := map[string]bool{phraseKey(title): true}
	for _, tag := range tags {
		seen[phraseKey(tag.Name)] = true
	}
	for _, item := range items {
		var phrase string
		if json.Unmarshal(item, &phrase) != nil {
			continue
		}
		phrase = norm.NFC.String(strings.TrimSpace(phrase))
		key := phraseKey(phrase)
		if !usableSearchPhrase(phrase, key) || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, phrase)
		if len(out) == maxSearchPhrases {
			break
		}
	}
	return out
}

func usableSearchPhrase(phrase, folded string) bool {
	n := utf8.RuneCountInString(phrase)
	return n >= minSearchPhraseRunes && n <= maxSearchPhraseRunes &&
		!strings.ContainsFunc(phrase, unicode.IsControl) && !strings.ContainsAny(phrase, "\u2028\u2029") &&
		!strings.Contains(folded, "://") && !strings.Contains(folded, "www.")
}

// phraseKey folds case and full-width forms so 「ＡＩ」 and 「ai」 count once.
func phraseKey(s string) string {
	return cases.Fold().String(norm.NFKC.String(strings.TrimSpace(s)))
}

// matchSearchPhrase mirrors searchPhraseHit for one lower-cased term.
func matchSearchPhrase(phrases []string, term string) (string, bool) {
	for _, phrase := range phrases {
		lower := strings.ToLower(phrase)
		if strings.Contains(lower, term) ||
			utf8.RuneCountInString(phrase) >= minReversePhraseRunes && strings.Contains(term, lower) {
			return phrase, true
		}
	}
	return "", false
}

// collectionSearchPhrases yields the phrases search and detail may use. They
// must belong to the current content, the note must still allow AI
// organization, and a run that used image material must still be covered by
// the current image consent (the same rule as pending suggestions).
const collectionSearchPhrases = `(SELECT oc.search_phrases FROM organization_current oc
	JOIN organization_runs r ON (r.user_id,r.id)=(oc.user_id,oc.run_id)
	WHERE (oc.user_id,oc.collection_id,oc.content_version)=(c.user_id,c.id,c.content_version) AND NOT c.ai_excluded
	  AND (r.image_user_policy_version IS NULL OR EXISTS(SELECT 1 FROM organization_current_image_runs ir
	    WHERE (ir.user_id,ir.run_id)=(r.user_id,r.id))))`

// searchPhraseHit is the SQL form of matchSearchPhrase. arg is the
// placeholder number of the lower-cased term; phrases.list is the lateral
// list joined by findCollections.
func searchPhraseHit(arg int) string {
	return fmt.Sprintf(`EXISTS(SELECT FROM jsonb_array_elements_text(phrases.list) p(v)
		WHERE strpos(lower(p.v),$%d)>0 OR (char_length(p.v)>=%d AND strpos($%d,lower(p.v))>0))`, arg, minReversePhraseRunes, arg)
}
