## MODIFIED Requirements

### Requirement: XML parsing for PubMed and PMC responses

The system SHALL parse PubMed `esummary`/`efetch` XML and PMC full-text XML in
`harness/src/literature/sources/pubmed.ts`, handling the PubMed DTD structures
(MedlineCitation, Article, Abstract, MeshHeadingList) and the PMC DTD structures
(body, sec, p).

#### Scenario: PubMed XML parsed to article details

- **WHEN** an `efetch` response contains a `PubmedArticleSet` document
- **THEN** the parser extracts `title`, `abstract`, `authors`, `journal`, `year`, `doi`, and `meshTerms` per article

#### Scenario: PMC XML parsed to full text

- **WHEN** an `efetch` PMC response contains a `pmc-articleset` document
- **THEN** the parser extracts section `heading`/`text` and the body, omitting figure/table markup
