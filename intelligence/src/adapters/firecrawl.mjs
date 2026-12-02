export class FirecrawlAdapter {
  constructor({ apiKey, baseUrl = "https://api.firecrawl.dev" } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async scrape(url, { formats = ["markdown"] } = {}) {
    if (!this.apiKey) throw new Error("FIRECRAWL_API_KEY is required");
    const response = await fetch(`${this.baseUrl}/v1/scrape`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url, formats })
    });
    if (!response.ok) throw new Error(`Firecrawl scrape failed: ${response.status}`);
    return response.json();
  }

  async search(query, { limit = 5 } = {}) {
    if (!this.apiKey) throw new Error("FIRECRAWL_API_KEY is required");
    const response = await fetch(`${this.baseUrl}/v1/search`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit })
    });
    if (!response.ok) throw new Error(`Firecrawl search failed: ${response.status}`);
    return response.json();
  }
}
