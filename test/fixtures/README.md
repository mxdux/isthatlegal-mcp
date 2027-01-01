# Test fixtures

These HTML snapshots were captured from [IsThatLegal.ca](https://www.isthatlegal.ca)
on 2026-12-31 solely so the test suite can run offline and deterministically:

| File | Source page |
| --- | --- |
| `homepage.html` | `https://www.isthatlegal.ca/` (sidebar taxonomy) |
| `topic-employment.html` | `index.php?name=employment` (topic overview) |
| `toc-administrative-a.html` | `index.php?name=administrative-A` (subject table of contents) |
| `article-administrative-nature.html` | `index.php?name=administrative.nature` (article) |

The page content remains © its author. Fixtures are test inputs only — the
server never serves them; at runtime it fetches pages live from the site.
If the site layout changes, re-capture these files and re-run `npm test`.
