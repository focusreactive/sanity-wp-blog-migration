# WordPress to Sanity migration

A working migration path from a WordPress blog into Sanity, plus a Next.js front end to read the result.

Point the endpoint at any WordPress site that exposes the standard REST API. It pulls posts, re-uploads the featured image and every inline image into the Sanity asset pipeline, rewrites the image URLs inside the body, and writes one `post` document per WordPress post.

- `frontend/` - Next.js 15 App Router site, Sanity Presentation Tool for visual editing, Live Content API, typed queries through Sanity TypeGen
- `studio/` - Sanity Studio for the target dataset
- `frontend/app/api/migrate-blogposts/route.ts` - the migration endpoint

## What the migration writes

| WordPress | Sanity |
|---|---|
| `title.rendered` | `title`, with HTML entities decoded |
| `slug` | `slug.current` |
| `content.rendered` | `legacyHTML` - the body HTML kept as-is, with every image URL repointed at the Sanity CDN |
| `excerpt.rendered` | `excerpt`, tags stripped |
| `date` | `date` |
| `featured_media` | `coverImage`, uploaded through `writeClient.assets.upload` |
| `id` | `legacyId`, and the document `_id` is `post-wp-<id>` |

`legacyId` is what makes a run repeatable. Every post is looked up by `legacyId` first, so a second run skips what is already there instead of duplicating it. Posts are processed one at a time with a 500 ms gap, so a large blog takes minutes rather than hammering the source site.

Keeping the body as HTML is deliberate. Converting WordPress markup to Portable Text is where a migration actually gets expensive, and the right conversion depends on which page builder and plugins the source site used - so this repo gets the content and the assets across, and leaves that decision open.

## Running a migration

Set `SANITY_API_WRITE_TOKEN` in `frontend/.env.local` - the endpoint answers 401 without it - then:

```bash
curl -X POST http://localhost:3000/api/migrate-blogposts \
  -H 'Content-Type: application/json' \
  -d '{"domain": "example.com", "count": 5}'
```

| Field | Default | Meaning |
|---|---|---|
| `domain` | required | the WordPress host, no scheme |
| `count` | 10 | how many posts to pull |

The response carries a per-post result plus a summary: migrated, skipped and failed counts, images processed, elapsed time. A `GET` on the same route reports readiness and which environment variables it can see.

## Getting started

```bash
pnpm install
cd studio && pnpm dev      # Sanity Studio
cd frontend && pnpm dev    # Next.js on :3000
```

Both `frontend/` and `studio/` ship a `.env.example`. The front end needs the project id, the dataset and a read token; the migration additionally needs a write token.

## Scope

This is a starting point, not a complete WordPress importer. It covers posts, their bodies and their images. Authors, categories, tags, custom post types, custom fields and redirects are not handled - on a real migration those are most of the work, and each one depends on how the source site was built.

## About

Built by [FocusReactive](https://focusreactive.com/), a headless CMS and eCommerce engineering agency. CMS migration is one of the things we do for a living - [how we scope one](https://focusreactive.com/headless-cms-migration-roadmap/).
