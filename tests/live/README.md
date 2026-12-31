# Live integration tests

Live tests call Audible directly. They check book and author metadata and chapter timings against Audible's JSON endpoints. They do not need Audible credentials or fetch author pages.

## Run the tests

```sh
RUN_LIVE_TESTS=true bun run test:live
```

Run one file when investigating a change:

```sh
RUN_LIVE_TESTS=true bun test tests/live/audible/books/chapter.live.test.ts
```

## What the tests cover

| File | Checks |
| --- | --- |
| `audible/books/api.live.test.ts` | Book metadata in multiple regions, response structure, and unavailable ASINs. |
| `audible/authors/api.live.test.ts` | Author identity, biography, image, and named tags in the US catalog. |
| `audible/books/chapter.live.test.ts` | Unsigned requests, chapter offsets, and runtime in the US and German catalogs. |

The GitHub Actions live-test workflow runs daily and supports manual runs. When a check reports `[AUDIBLE API CHANGE]` or fails, check the upstream response in the affected region. Update the relevant helper and its unit tests before rerunning the live check.
