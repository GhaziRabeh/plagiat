# plagiat: in-house similarity check

Free similarity check for conference submissions (step 1 of the plagiarism-check plan):

- **Within the event:** every new paper is compared with the event's earlier submissions, which catches duplicate submissions, salami slicing and self-copies.
- **Open-access sources:** likely matches are looked up in OpenAlex (abstracts) and CORE (full texts) by title and keywords. Only the title and keywords leave the server; the manuscript never does.

It does not cover paywalled journals. The official report still needs iThenticate (step 2).

Full description of the algorithm and architecture: [docs/similarity-check-algorithm-architecture.docx](docs/similarity-check-algorithm-architecture.docx) (English), [docs/controle-similarite-algorithme-architecture.docx](docs/controle-similarite-algorithme-architecture.docx) (French).

## Algorithm

1. Extract the PDF text and cut the References section.
2. Normalize: lowercase, remove accents, punctuation and stop-words.
3. Make 5-word shingles and hash them (FNV-1a).
4. Winnowing (window 4): keep the smallest hash of each window. Any copied run of 8 or more meaningful words is guaranteed to be caught.
5. Compare fingerprint sets: containment `|A∩B|/|A|` per source, Jaccard for pairs.
6. Overall score = share of the paper's fingerprints matched by at least one source.
7. Level: `low` < 15%, `review` 15 to 30%, `high` > 30%.

### Reworded text (same meaning, other words)

Copying with synonyms breaks the 5-word shingles, so a second check works on sentences ([src/paraphrase.js](src/paraphrase.js)):

1. Each word is reduced to its stem (`controlled`, `controlling` → `control`), then to its synonym group: `use`, `utilize`, `employ` and `apply` all count as the same meaning. The list has about 90 groups of common academic words.
2. The paper and each source are split into sentences. Each sentence becomes the set of its meanings.
3. A paper sentence matches a source sentence when both have at least 6 meanings, share at least 5, and their Dice similarity `2·|A∩B| / (|A|+|B|)` is at least 0.6. Word order does not matter.
4. Sentences already mostly copied word for word are not counted twice.
5. Reported: `reworded.score` (% of the paper's words in reworded sentences), and `similarity.score` = copied + reworded, with the same levels as above.

In the results, red is a word identical to the source, purple a different word with the same meaning (with the pairs listed, e.g. `ensures ≈ guarantees`).

It catches copying with light edits and synonym swaps. It does not catch deep paraphrase (sentences rebuilt with other ideas), words outside the synonym list, or translation.

## Run

```bash
npm install
npm test
cp .env.example .env     # set SIMILARITY_API_KEY, optionally CORE_API_KEY
npm start                # http://localhost:4100
```

`npm start` reads `.env` if it exists (Node 22+).

**Test page:** open http://localhost:4100/ and upload a PDF. That's all: no key, title or keywords to type. The title and keywords are read from the paper ("Keywords—" or "Index Terms—" line), and papers go to the event `test`. Sample PDFs are in `samples/`: upload `P1-original.pdf` then `P2-copy.pdf` to see a duplicate flagged, and `P4-reworded.pdf` to see the same text rewritten with synonyms flagged as reworded.

Requests from this computer itself (loopback, no proxy header) are accepted without the key, which is what lets the page work. Everything else still needs the key. Set `LOCAL_NO_KEY=false` to turn this off, for example on a server behind a reverse proxy on the same machine.

Check a folder of PDFs without the server:

```bash
node src/cli.js ./papers              # compare them with each other
node src/cli.js ./papers --external   # also look up OpenAlex / CORE
node src/cli.js ./papers --json
```

## API

Auth header: `Authorization: Bearer <SIMILARITY_API_KEY>` (or `x-api-key`).

**Interactive documentation:** open http://localhost:4100/docs. Every endpoint is listed with its fields, responses and a real example, plus a *Try it* form (upload a PDF, see the JSON and a summary) and the matching `curl` command. The OpenAPI 3 spec is at http://localhost:4100/openapi.json; import it into Postman, Insomnia or Swagger. Both pages are public; the API calls still need the key, except from the server's own computer.

To show it to the team, run the server on one computer and share `http://<that computer's IP>:4100/docs` and the API key. Windows may ask to allow Node.js through the firewall the first time (allow it on private networks only).

### `POST /check`

multipart/form-data, or a raw `application/pdf` body with the fields as query parameters.

| field | |
|---|---|
| `file` | the PDF |
| `paperId` | submission id; the paper is stored for later comparisons |
| `event` | event slug (e.g. `codit2027`); papers are only compared within one event |
| `title`, `keywords` | used for the OpenAlex/CORE lookup (keywords: comma list or JSON array) |
| `external` | `false` to skip the OpenAlex/CORE lookup |

Response:

```json
{
  "paperId": "2", "event": "codit2027",
  "score": 70, "level": "high",
  "reworded": { "score": 5, "words": 3 },
  "similarity": { "score": 75, "level": "high", "words": 43 },
  "sources": [
    { "title": "[Same event] Adaptive sliding mode control…", "url": "paper:1",
      "kind": "event", "score": 70, "sourceCoverage": 70,
      "rewordedScore": 5, "similarity": 75,
      "passages": [ … ], "reworded": [ { "similarity": 83, "synonyms": [ … ], "input": [ … ], "source": [ … ] } ] }
  ],
  "checked": { "eventPapers": 1, "externalSources": 10 },
  "warnings": ["CORE_API_KEY not set: full-text lookup in CORE skipped"]
}
```

`score` is the % copied word for word, `reworded.score` the % in reworded sentences, `similarity.score` both together. Per source, `sources[].score` is the % of the submission copied from that source, `rewordedScore` the % reworded from it. `sourceCoverage` is the % of the source found in the submission.

### `POST /check/event`

JSON `{ "event": "codit2027" }`. Returns all matching pairs among the event's stored papers.

### `DELETE /papers/:event/:paperId`

Forget a withdrawn submission.

## Connecting the app

Set in the app:

```
SIMILARITY_API_URL=http://<host>:4100/check
SIMILARITY_API_KEY=<same key>
```

The route `app/api/manage/[slug]/similarity/run` must send the PDF as `file` with `paperId`, `event` (the slug), `title` and `keywords`, then save `score` and `sources`. If the route currently sends a different field layout, adapt either side; the expected request is above.

## Data and confidentiality

Submission texts are stored in `data/<event>.json` on this server only. Delete the file after the event, or call `DELETE /papers/...` for withdrawn papers.
