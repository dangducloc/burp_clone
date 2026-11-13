// Sitemap types (M10, full sitemap over recorded flows).

export interface SitemapFile {
	method: string;
	target: string;
	path: string;
	query: string;
	params: string[];
	count: number;
	last_ts: number;
	statuses: number[];
}

export interface SitemapNode {
	segment: string;
	path: string;
	children: SitemapNode[];
	files: SitemapFile[];
}

export interface SitemapHost {
	scheme: string;
	host: string;
	port: number;
	count: number;
	last_ts: number;
	files: SitemapFile[];
	nodes: SitemapNode[];
}

export interface Sitemap {
	hosts: SitemapHost[];
	flows: number;
}
