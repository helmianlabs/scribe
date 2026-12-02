export class FirecrawlAdapter {
  constructor({ apiKey, baseUrl = "https://api.firecrawl.dev" } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  headers() {
    return {
      ...(this.apiKey ? { "Authorization": `Bearer ${this.apiKey}` } : {}),
      "Content-Type": "application/json"
    };
  }

  async request(path, body) {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Firecrawl ${path} failed: ${response.status}${detail ? ` — ${detail.slice(0, 300)}` : ""}`);
    }
    return response.json();
  }

  async scrape(url, { formats = ["markdown"], ...options } = {}) {
    return this.request("/v2/scrape", { url, formats, ...options });
  }

  async search(query, {
    limit = 5,
    sources = ["web"],
    categories,
    location,
    includeDomains,
    excludeDomains,
    scrapeOptions = { formats: ["markdown"] }
  } = {}) {
    return this.request("/v2/search", {
      query,
      limit,
      sources,
      ...(categories ? { categories } : {}),
      ...(location ? { location } : {}),
      ...(includeDomains ? { includeDomains } : {}),
      ...(excludeDomains ? { excludeDomains } : {}),
      scrapeOptions
    });
  }

  async searchGovernment(query, options = {}) {
    return this.search(query, { ...options, categories: ["gov"] });
  }

  async discoverDataTools(query, { limit = 5, ...options } = {}) {
    return this.search(query, { ...options, limit, sources: ["alexandria"] });
  }
}
