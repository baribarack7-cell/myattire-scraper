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

      let largestImage = null, largestArea = 0;
      for (const img of document.querySelectorAll('img')) {
        const area = img.naturalWidth * img.naturalHeight;
        const src = img.src || img.getAttribute('data-src');
        if (area > largestArea && src?.startsWith('http') &&
            !src.includes('logo') && !src.includes('icon') &&
            img.naturalWidth > 200 && img.naturalHeight > 200) {
          largestArea = area;
          largestImage = src;
        }
      }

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

app.listen(PORT, () => console.log(`MyAttire Scraper running on port ${PORT}`));
