const express = require('express');
const puppeteer = require('puppeteer');

const app = express();
app.use(express.json());

const API_KEY = process.env.SCRAPER_API_KEY || 'mya_scraper_key';
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const key = req.headers['x-api-key'] || req.query.api_key;
  if (key !== API_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'myattire-scraper' });
});

app.post('/extract', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Missing url' });

  let browser;
  try {
    console.log(`Extracting from: ${url}`);

    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--single-process',
        '--disable-gpu',
      ],
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3 });
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-GB,en;q=0.9',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2000);

    const result = await page.evaluate(() => {
      const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content');
      const twitterImage = document.querySelector('meta[name="twitter:image"]')?.getAttribute('content');

      let schemaImage = null, schemaName = null, schemaPrice = null;
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const script of scripts) {
        try {
          const data = JSON.parse(script.textContent);
          const items = Array.isArray(data) ? data : [data];
          for (const item of items) {
            if (item['@type'] === 'Product') {
              schemaImage = item.image?.url || (Array.isArray(item.image) ? item.image[0]?.url || item.image[0] : item.image);
              schemaName = item.name;
              schemaPrice = item.offers?.price ? `${item.offers.priceCurrency || ''} ${item.offers.price}`.trim() : null;
              if (schemaImage) break;
            }
          }
        } catch(e) {}
      }

      // Score each image for FASHN suitability
      let bestImage = null;
      let bestScore = 0;

      for (const img of document.querySelectorAll('img')) {
        const src = img.src || img.getAttribute('data-src') || img.getAttribute('data-lazy') || img.getAttribute('data-original');
        if (!src || !src.startsWith('http')) continue;

        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;

        // Skip tiny images, icons, logos
        if (width < 300 || height < 300) continue;

        const srcLower = src.toLowerCase();
        const altLower = (img.alt || '').toLowerCase();

        // Skip unwanted images
        if (srcLower.includes('logo') || srcLower.includes('icon') ||
            srcLower.includes('banner') || srcLower.includes('badge') ||
            srcLower.includes('sprite') || srcLower.includes('placeholder') ||
            srcLower.includes('avatar') || srcLower.includes('swatch') ||
            srcLower.includes('color') || srcLower.includes('colour')) continue;

        let score = width * height; // base score = size

        // Boost for front/main product indicators
        if (srcLower.includes('front') || altLower.includes('front')) score *= 2;
        if (srcLower.includes('main') || altLower.includes('main')) score *= 1.8;
        if (srcLower.includes('product') || altLower.includes('product')) score *= 1.5;
        if (srcLower.includes('_1') || srcLower.includes('-1') || srcLower.includes('_01')) score *= 1.7;
        if (srcLower.includes('model') || altLower.includes('model')) score *= 1.3;

        // Penalise back/side/detail shots
        if (srcLower.includes('back') || altLower.includes('back')) score *= 0.2;
        if (srcLower.includes('detail') || altLower.includes('detail')) score *= 0.3;
        if (srcLower.includes('side') || altLower.includes('side')) score *= 0.3;
        if (srcLower.includes('lifestyle') || altLower.includes('lifestyle')) score *= 0.4;
        if (srcLower.includes('thumb') || srcLower.includes('thumbnail')) score *= 0.5;

        // Boost portrait orientation (clothing photos are usually taller than wide)
        if (height > width) score *= 1.4;

        // Boost white/plain background indicators
        if (srcLower.includes('white') || srcLower.includes('studio')) score *= 1.2;

        if (score > bestScore) {
          bestScore = score;
          bestImage = src;
        }
      }

      const largestImage = bestImage;

      const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
      const priceAmount = document.querySelector('meta[property="product:price:amount"]')?.getAttribute('content');
      const priceCurrency = document.querySelector('meta[property="product:price:currency"]')?.getAttribute('content');

      return {
        imageUrl: schemaImage || ogImage || twitterImage || largestImage || null,
        productName: schemaName || ogTitle || document.title || null,
        price: schemaPrice || (priceAmount ? `${priceCurrency || ''} ${priceAmount}`.trim() : null),
      };
    });

    await browser.close();

    let imageUrl = result.imageUrl;
    if (imageUrl?.startsWith('//')) imageUrl = 'https:' + imageUrl;
    else if (imageUrl?.startsWith('/')) imageUrl = new URL(url).origin + imageUrl;

    console.log(`Result: ${imageUrl?.substring(0, 80)}`);
    res.json({ imageUrl: imageUrl || null, productName: result.productName, price: result.price });

  } catch (error) {
    console.error('Error:', error.message);
    if (browser) await browser.close().catch(() => {});
    res.status(500).json({ imageUrl: null, productName: null, price: null, error: error.message });
  }
});

app.post('/search-price', async (req, res) => {
  const { query, originalPrice, originalUrl } = req.body;
  if (!query) return res.status(400).json({ error: 'Missing query' });

  let browser;
  try {
    console.log(`Searching price for: ${query}`);

    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox', '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', '--no-first-run',
        '--no-zygote', '--single-process', '--disable-gpu',
      ],
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    await page.setViewport({ width: 1280, height: 800 });

    // Search Bing Shopping
    const searchQuery = encodeURIComponent(query);
    await page.goto(`https://www.bing.com/shop?q=${searchQuery}&filters=ex1%3a"ez1"`, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });

    await page.waitForTimeout(2000);

    const results = await page.evaluate(() => {
      const items = [];

      // Bing Shopping result selectors
      const cards = document.querySelectorAll('.br-item, .br-pdItem, [data-bm="53"], .ite_cont');

      for (const card of cards) {
        try {
          const nameEl = card.querySelector('.br-pdItem-title, .item-title, [class*="title"]');
          const priceEl = card.querySelector('.br-pdItem-prc, .price, [class*="price"]');
          const shopEl = card.querySelector('.br-pdItem-seller, .seller, [class*="seller"], [class*="store"]');
          const linkEl = card.querySelector('a');

          const name = nameEl?.textContent?.trim();
          const priceText = priceEl?.textContent?.trim();
          const shop = shopEl?.textContent?.trim();
          const href = linkEl?.href;

          if (name && priceText && href) {
            // Extract numeric price
            const priceMatch = priceText.match(/[\d,.]+/);
            const price = priceMatch ? parseFloat(priceMatch[0].replace(',', '')) : null;

            items.push({
              name: name.substring(0, 60),
              price: price,
              priceText: priceText.substring(0, 20),
              shop: shop?.substring(0, 30) || 'View item',
              url: href,
            });
          }
        } catch(e) {}

        if (items.length >= 5) break;
      }

      return items;
    });

    await browser.close();

    // Sort by price if available
    const sorted = results
      .filter(r => r.price !== null)
      .sort((a, b) => a.price - b.price)
      .slice(0, 4);

    console.log(`Found ${sorted.length} price results for: ${query}`);
    res.json({ results: sorted });

  } catch (error) {
    console.error('Price search error:', error.message);
    if (browser) await browser.close().catch(() => {});
    res.status(500).json({ results: [], error: error.message });
  }
});

app.listen(PORT, () => console.log(`MyAttire Scraper running on port ${PORT}`));
