import { dataset, projectId } from '@/sanity/lib/api'
import { writeClient } from '@/sanity/lib/writeClient'
import { NextRequest, NextResponse } from 'next/server'

// ============================================================================
// Types
// ============================================================================

interface WPPost {
  id: number
  date: string
  slug: string
  title: { rendered: string }
  content: { rendered: string }
  excerpt: { rendered: string }
  featured_media: number
}

interface WPMedia {
  id: number
  source_url: string
  alt_text?: string
}

interface MigrationResult {
  legacyId: number
  sanityId?: string
  title: string
  status: 'success' | 'skipped' | 'failed'
  featuredImage: boolean
  contentImages: number
  error?: string
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Decode HTML entities (&#8217; → ', &amp; → &, etc.)
 */
function decodeHtmlEntities(text: string): string {
  if (!text) return ''

  const entities: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"', 
    '&#39;': "'",
    '&#8217;': "'",
    '&#8216;': "'",
    '&#8220;': '"',
    '&#8221;': '"',
    '&#8211;': '–',
    '&#8212;': '—',
    '&#8230;': '…',
    '&nbsp;': ' ',
    '&#160;': ' ',
    '&hellip;': '…',
    '&mdash;': '—',
    '&ndash;': '–',
    '&rsquo;': "'",
    '&lsquo;': "'",
    '&rdquo;': '"',
    '&ldquo;': '"',
  }

  let decoded = text
  for (const [entity, char] of Object.entries(entities)) {
    decoded = decoded.replace(new RegExp(entity, 'g'), char)
  }

  // Handle numeric entities (&#xxx;)
  decoded = decoded.replace(/&#(\d+);/g, (_, num) =>
    String.fromCharCode(parseInt(num))
  )

  // Handle hex entities (&#xXXX;)
  decoded = decoded.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  )

  return decoded
}

/**
 * Strip HTML tags and decode entities for clean text (used for excerpt)
 */
function stripHtml(html: string): string {
  if (!html) return ''

  let text = html.replace(/<[^>]*>/g, '')
  text = decodeHtmlEntities(text)
  text = text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim()

  return text
}

/**
 * Download image from URL and return as Buffer
 */
async function downloadImage(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; SanityMigration/1.0)',
    },
  })

  if (!response.ok) {
    throw new Error(`Failed to download image: ${response.status} ${response.statusText}`)
  }

  const arrayBuffer = await response.arrayBuffer()
  return Buffer.from(arrayBuffer)
}

/**
 * Upload image buffer to Sanity and return asset reference
 */
async function uploadImageToSanity(
  buffer: Buffer,
  filename: string
): Promise<{ _type: 'image'; asset: { _type: 'reference'; _ref: string } }> {
  const asset = await writeClient.assets.upload('image', buffer, {
    filename,
  })

  return {
    _type: 'image',
    asset: {
      _type: 'reference',
      _ref: asset._id,
    },
  }
}

/**
 * Get Sanity CDN URL for an uploaded asset
 */
function getSanityImageUrl(assetId: string): string {
  // Asset ID format: image-{hash}-{width}x{height}-{format}
  // Convert to URL format
  const parts = assetId.replace('image-', '').split('-')
  const hash = parts[0]
  const dimensions = parts[1]
  const format = parts[2]

  return `https://cdn.sanity.io/images/${projectId}/${dataset}/${hash}-${dimensions}.${format}`
}

/**
 * Extract all image URLs from HTML content
 */
function extractImageUrls(html: string): string[] {
  const imgRegex = /<img[^>]+src=["']([^"']+)["']/gi
  const urls: string[] = []
  let match

  while ((match = imgRegex.exec(html)) !== null) {
    const url = match[1]
    // Only process absolute URLs or WordPress upload URLs
    if (url && (url.startsWith('http') || url.includes('/wp-content/uploads/'))) {
      urls.push(url)
    }
  }

  // Return unique URLs only
  return [...new Set(urls)]
}

/**
 * Replace old image URLs with new Sanity URLs in HTML content
 */
function replaceImageUrls(html: string, urlMap: Map<string, string>): string {
  let result = html

  for (const [oldUrl, newUrl] of urlMap) {
    // Replace all occurrences of the old URL
    result = result.split(oldUrl).join(newUrl)
  }

  return result
}

/**
 * Fetch posts from WordPress REST API with pagination
 */
async function fetchWPPosts(domain: string, count: number): Promise<WPPost[]> {
  const posts: WPPost[] = []
  const perPage = Math.min(count, 100) // WP max is 100
  let page = 1
  let remaining = count

  while (remaining > 0) {
    const fetchCount = Math.min(remaining, perPage)
    const url = `https://${domain}/wp-json/wp/v2/posts?per_page=${fetchCount}&page=${page}&_fields=id,date,slug,title,content,excerpt,featured_media`

    console.log(`Fetching page ${page}: ${url}`)

    const response = await fetch(url)

    if (!response.ok) {
      if (response.status === 400 && page > 1) {
        // No more pages
        break
      }
      throw new Error(`WP API error: ${response.status} ${response.statusText}`)
    }

    const pagePosts: WPPost[] = await response.json()

    if (pagePosts.length === 0) {
      break
    }

    posts.push(...pagePosts)
    remaining -= pagePosts.length
    page++

    // If we got less than requested, no more pages
    if (pagePosts.length < fetchCount) {
      break
    }
  }

  return posts.slice(0, count) // Ensure we don't return more than requested
}

/**
 * Fetch featured media details from WordPress
 */
async function fetchWPMedia(domain: string, mediaId: number): Promise<WPMedia | null> {
  if (!mediaId || mediaId === 0) {
    return null
  }

  try {
    const url = `https://${domain}/wp-json/wp/v2/media/${mediaId}?_fields=id,source_url,alt_text`
    const response = await fetch(url)

    if (!response.ok) {
      console.warn(`Failed to fetch media ${mediaId}: ${response.status}`)
      return null
    }

    return await response.json()
  } catch (error) {
    console.warn(`Error fetching media ${mediaId}:`, error)
    return null
  }
}

/**
 * Check if a post with the given legacyId already exists in Sanity
 */
async function postExists(legacyId: number): Promise<boolean> {
  const existing = await writeClient.fetch(
    `*[_type == "post" && legacyId == $legacyId][0]._id`,
    { legacyId }
  )
  return !!existing
}

/**
 * Sleep for specified milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ============================================================================
// Main Migration Logic
// ============================================================================

async function migratePost(
  domain: string,
  post: WPPost,
  index: number,
  total: number
): Promise<MigrationResult> {
  const decodedTitle = decodeHtmlEntities(post.title?.rendered || 'Untitled')
  console.log(`\n[${index + 1}/${total}] Processing: "${decodedTitle}" (ID: ${post.id})`)

  // Check if already migrated
  if (await postExists(post.id)) {
    console.log(`  ⏭️  Skipping - already exists in Sanity`)
    return {
      legacyId: post.id,
      title: decodedTitle,
      status: 'skipped',
      featuredImage: false,
      contentImages: 0,
    }
  }

  try {
    let coverImage = null
    let contentImagesCount = 0
    let processedContent = post.content?.rendered || ''

    // 1. Process featured image
    if (post.featured_media && post.featured_media > 0) {
      console.log(`  📷 Fetching featured image metadata...`)
      const media = await fetchWPMedia(domain, post.featured_media)

      if (media?.source_url) {
        try {
          console.log(`  ⬇️  Downloading: ${media.source_url.substring(0, 60)}...`)
          const imageBuffer = await downloadImage(media.source_url)

          console.log(`  ⬆️  Uploading to Sanity...`)
          const filename = `wp-${post.id}-featured.${media.source_url.split('.').pop()?.split('?')[0] || 'jpg'}`
          coverImage = await uploadImageToSanity(imageBuffer, filename)

          // Add alt text if available
          if (media.alt_text) {
            (coverImage as any).alt = media.alt_text
          }

          console.log(`  ✅ Featured image uploaded`)
        } catch (error) {
          console.warn(`  ⚠️  Featured image failed:`, error)
        }
      }
    }

    // 2. Process content images
    const contentImageUrls = extractImageUrls(processedContent)
    if (contentImageUrls.length > 0) {
      console.log(`  🖼️  Found ${contentImageUrls.length} images in content`)
      const urlMap = new Map<string, string>()

      for (const imageUrl of contentImageUrls) {
        try {
          // Make URL absolute if needed
          let absoluteUrl = imageUrl
          if (imageUrl.startsWith('/')) {
            absoluteUrl = `https://${domain}${imageUrl}`
          }

          const imageBuffer = await downloadImage(absoluteUrl)
          const filename = `wp-${post.id}-content-${contentImagesCount}.${absoluteUrl.split('.').pop()?.split('?')[0] || 'jpg'}`
          const uploadedImage = await uploadImageToSanity(imageBuffer, filename)

          // Get the Sanity CDN URL
          const newUrl = getSanityImageUrl(uploadedImage.asset._ref)
          urlMap.set(imageUrl, newUrl)
          contentImagesCount++

          console.log(`  ✅ Content image ${contentImagesCount}/${contentImageUrls.length} uploaded`)
        } catch (error) {
          console.warn(`  ⚠️  Content image failed: ${imageUrl}`, error)
        }
      }

      // Replace old URLs with new ones in content
      if (urlMap.size > 0) {
        processedContent = replaceImageUrls(processedContent, urlMap)
      }
    }

    // 3. Create post document in Sanity
    const postData = {
      _type: 'post',
      _id: `post-wp-${post.id}`,
      title: decodedTitle,
      slug: {
        _type: 'slug',
        current: post.slug,
      },
      excerpt: stripHtml(post.excerpt?.rendered || ''),
      date: post.date,
      legacyId: post.id,
      legacyHTML: processedContent,
      ...(coverImage && { coverImage }),
    }

    console.log(`  💾 Creating post in Sanity...`)
    const result = await writeClient.createOrReplace(postData)
    console.log(`  ✅ Post created: ${result._id}`)

    return {
      legacyId: post.id,
      sanityId: result._id,
      title: decodedTitle,
      status: 'success',
      featuredImage: !!coverImage,
      contentImages: contentImagesCount,
    }
  } catch (error: any) {
    console.error(`  ❌ Failed:`, error.message)
    return {
      legacyId: post.id,
      title: decodedTitle,
      status: 'failed',
      featuredImage: false,
      contentImages: 0,
      error: error.message,
    }
  }
}

// ============================================================================
// API Route Handlers
// ============================================================================

export async function POST(request: NextRequest) {
  const startTime = Date.now()

  try {
    // Check for write token
    if (!process.env.SANITY_API_WRITE_TOKEN) {
      return NextResponse.json(
        {
          error: 'Missing SANITY_API_WRITE_TOKEN',
          hint: 'Add SANITY_API_WRITE_TOKEN to your .env.local file',
        },
        { status: 401 }
      )
    }

    // Parse request body
    const body = await request.json()
    const { domain, count = 10 } = body

    if (!domain) {
      return NextResponse.json(
        { error: 'Missing required parameter: domain' },
        { status: 400 }
      )
    }

    console.log('🚀 Starting WordPress to Sanity migration')
    console.log(`📍 Domain: ${domain}`)
    console.log(`📊 Posts to migrate: ${count}`)

    // Fetch posts from WordPress
    console.log('\n📥 Fetching posts from WordPress...')
    const posts = await fetchWPPosts(domain, count)
    console.log(`✅ Fetched ${posts.length} posts`)

    if (posts.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'No posts found to migrate',
        summary: { total: 0, migrated: 0, skipped: 0, failed: 0 },
      })
    }

    // Migrate each post
    const results: MigrationResult[] = []

    for (let i = 0; i < posts.length; i++) {
      const result = await migratePost(domain, posts[i], i, posts.length)
      results.push(result)

      // Rate limiting: 500ms delay between posts
      if (i < posts.length - 1) {
        await sleep(500)
      }
    }

    // Calculate summary
    const migrated = results.filter((r) => r.status === 'success').length
    const skipped = results.filter((r) => r.status === 'skipped').length
    const failed = results.filter((r) => r.status === 'failed').length
    const totalImages = results.reduce(
      (sum, r) => sum + (r.featuredImage ? 1 : 0) + r.contentImages,
      0
    )
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(2)

    // Log summary
    console.log('\n' + '='.repeat(50))
    console.log('📊 MIGRATION SUMMARY')
    console.log('='.repeat(50))
    console.log(`✅ Migrated: ${migrated}`)
    console.log(`⏭️  Skipped: ${skipped}`)
    console.log(`❌ Failed: ${failed}`)
    console.log(`🖼️  Images processed: ${totalImages}`)
    console.log(`⏱️  Total time: ${totalTime}s`)

    return NextResponse.json({
      success: true,
      summary: {
        total: posts.length,
        migrated,
        skipped,
        failed,
        imagesProcessed: totalImages,
        timeSeconds: parseFloat(totalTime),
      },
      posts: results,
      errors: results.filter((r) => r.status === 'failed'),
    })
  } catch (error: any) {
    console.error('❌ Migration failed:', error)
    return NextResponse.json(
      {
        error: 'Migration failed',
        message: error.message,
      },
      { status: 500 }
    )
  }
}

export async function GET() {
  return NextResponse.json({
    status: 'ready',
    usage: {
      method: 'POST',
      body: {
        domain: 'WordPress domain (e.g., "indexsy.com")',
        count: 'Number of posts to migrate (default: 10)',
      },
      example: `curl -X POST "http://localhost:3000/api/migrate-blogposts" -H "Content-Type: application/json" -d '{"domain": "indexsy.com", "count": 5}'`,
    },
    requirements: {
      SANITY_API_WRITE_TOKEN: !!process.env.SANITY_API_WRITE_TOKEN,
    },
  })
}
