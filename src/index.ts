type SourceConfig = {
	company: "Microsoft" | "Qualcomm";
	apiBaseUrl: string;
	domain: string;
	professionFilter?: string;
	includeKeywords: string[];
	extraExcludeKeywords?: string[];
};

type Job = {
	company: SourceConfig["company"];
	jobId: string;
	title: string;
	location: string;
	url: string;
	postedTs?: number;
};

type SearchApiResponse = {
	data?: {
		positions?: SearchPosition[];
	};
};

type SearchPosition = {
	id?: number | string;
	displayJobId?: string;
	atsJobId?: string;
	name?: string;
	locations?: string[];
	standardizedLocations?: string[];
	positionUrl?: string;
	postedTs?: number;
};

type RunSummary = {
	fetchedJobs: number;
	matchedJobs: number;
	newJobs: number;
	alerts: string[];
};

export interface Env {
	SEEN_JOBS: KVNamespace;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_CHAT_ID: string;
}

const SOURCES: SourceConfig[] = [
	{
		company: "Microsoft",
		apiBaseUrl: "https://apply.careers.microsoft.com/api/pcsx/search",
		domain: "microsoft.com",
		professionFilter: "Software Engineering",
		includeKeywords: [
			"software engineer",
			"software engineer 2",
			"software engineering",
			"full stack engineer",
			"sde2",
			"sde",
			"software ai",
			"software coreai",
			"backend",
		],
	},
	{
		company: "Qualcomm",
		apiBaseUrl: "https://careers.qualcomm.com/api/pcsx/search",
		domain: "qualcomm.com",
		includeKeywords: [
			"software engineer",
			"software engineering",
			"full stack engineer",
			"sde2",
			"sde",
			"machine learning engineer",
			"generative ai",
			"data scientist",
			"ai engineer",
			"artificial intelligence",
			"ml engineer",
		],
		extraExcludeKeywords: ["staff"],
	},
];

const GLOBAL_EXCLUDE_KEYWORDS = [
	"senior",
	"principal",
	"prinicial",
	"poly",
	"clearance",
	"security clearance",
	"top secret",
	"secret clearance",
	"ts/sci",
	"sc clearance",
];

const LOCATION_KEYWORDS = ["united states", "remote"];
const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
	"(KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
const MAX_PAGES = 10;
const PAGE_SIZE = 10;
const RECENT_POST_MINUTES = 60;
const SEEN_JOB_TTL_SECONDS = 60 * 60 * 24 * 30;

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/run") {
			const summary = await runWatcher(env);
			return Response.json(summary);
		}

		return new Response("Use /run to trigger a manual check.", { status: 200 });
	},

	async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
		await runWatcher(env);
	},
} satisfies ExportedHandler<Env>;

async function runWatcher(env: Env): Promise<RunSummary> {
	validateEnv(env);

	const jobs = await fetchJobs();
	const matchedJobs = jobs.filter((job) => matchesFilters(job));
	const newJobs: Job[] = [];
	const alerts: string[] = [];

	for (const job of matchedJobs) {
		const seenKey = buildSeenJobKey(job);
		const alreadySeen = await env.SEEN_JOBS.get(seenKey);
		if (alreadySeen) {
			continue;
		}

		const alertText = formatAlert(job);
		await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, alertText);
		await env.SEEN_JOBS.put(seenKey, "1", { expirationTtl: SEEN_JOB_TTL_SECONDS });
		newJobs.push(job);
		alerts.push(alertText);
	}

	return {
		fetchedJobs: jobs.length,
		matchedJobs: matchedJobs.length,
		newJobs: newJobs.length,
		alerts,
	};
}

function validateEnv(env: Env): void {
	if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
		throw new Error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID secret.");
	}
	if (!env.SEEN_JOBS) {
		throw new Error("Missing SEEN_JOBS KV binding.");
	}
}

async function fetchJobs(): Promise<Job[]> {
	const jobs: Job[] = [];

	for (const source of SOURCES) {
		for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
			const start = pageIndex * PAGE_SIZE;
			const response = await fetch(buildSearchApiUrl(source, start), {
				headers: {
					"User-Agent": USER_AGENT,
					Accept: "application/json",
				},
			});

			if (!response.ok) {
				throw new Error(
					`Failed to fetch ${source.company} jobs: ${response.status} ${response.statusText}`,
				);
			}

			const payload = (await response.json()) as SearchApiResponse;
			const positions = payload.data?.positions ?? [];
			if (positions.length === 0) {
				break;
			}

			for (const position of positions) {
				jobs.push(jobFromPosition(source, position));
			}
		}
	}

	const deduped = new Map<string, Job>();
	for (const job of jobs) {
		deduped.set(buildSeenJobKey(job), job);
	}
	return [...deduped.values()];
}

function buildSearchApiUrl(source: SourceConfig, start: number): string {
	const params = new URLSearchParams({
		domain: source.domain,
		query: "",
		location: "",
		start: String(start),
		sort_by: "date",
	});

	if (source.professionFilter) {
		params.set("filter_profession", source.professionFilter);
	}

	return `${source.apiBaseUrl}?${params.toString()}`;
}

function jobFromPosition(source: SourceConfig, position: SearchPosition): Job {
	const locations = position.locations ?? position.standardizedLocations ?? [];
	const positionUrl = position.positionUrl ?? "";
	const baseUrl =
		source.company === "Microsoft"
			? "https://apply.careers.microsoft.com"
			: "https://careers.qualcomm.com";

	return {
		company: source.company,
		jobId: String(position.displayJobId ?? position.atsJobId ?? position.id ?? ""),
		title: String(position.name ?? "").trim(),
		location: locations.join(", "),
		url: new URL(positionUrl, baseUrl).toString(),
		postedTs: position.postedTs,
	};
}

function matchesFilters(job: Job): boolean {
	const title = job.title.toLowerCase();
	const location = job.location.toLowerCase();
	const source = SOURCES.find((item) => item.company === job.company);
	if (!source) {
		return false;
	}

	const includeMatch = source.includeKeywords.some((keyword) => title.includes(keyword));
	const excludeKeywords = GLOBAL_EXCLUDE_KEYWORDS.concat(source.extraExcludeKeywords ?? []);
	const excluded = excludeKeywords.some((keyword) => title.includes(keyword));
	const locationMatch = LOCATION_KEYWORDS.some((keyword) => location.includes(keyword));

	let recentEnough = true;
	if (job.postedTs) {
		const maxAgeSeconds = RECENT_POST_MINUTES * 60;
		recentEnough = Date.now() / 1000 - job.postedTs <= maxAgeSeconds;
	}

	return includeMatch && !excluded && locationMatch && recentEnough;
}

function buildSeenJobKey(job: Job): string {
	return `${job.company}:${job.jobId}`;
}

function formatAlert(job: Job): string {
	return [
		`New ${job.company} role matched`,
		`Title: ${job.title}`,
		`Location: ${job.location || "Unknown"}`,
		`Job ID: ${job.jobId}`,
		`Posted: ${formatPostedAge(job.postedTs)}`,
		`Link: ${job.url}`,
	].join("\n");
}

function formatPostedAge(postedTs?: number): string {
	if (!postedTs) {
		return "Unknown";
	}

	const now = new Date();
	const posted = new Date(postedTs * 1000);
	const ageMilliseconds = Math.max(0, now.getTime() - posted.getTime());
	const minutes = Math.floor(ageMilliseconds / 60_000);
	const hours = Math.floor(ageMilliseconds / 3_600_000);

	if (minutes < 60) {
		return `${minutes} minute(s) ago`;
	}
	if (hours < 24) {
		return `${hours} hour(s) ago`;
	}

	const nowMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const postedMidnight = new Date(
		posted.getFullYear(),
		posted.getMonth(),
		posted.getDate(),
	).getTime();
	const calendarDays = Math.max(1, Math.round((nowMidnight - postedMidnight) / 86_400_000));
	return `${calendarDays} day(s) ago`;
}

async function sendTelegramMessage(
	botToken: string,
	chatId: string,
	text: string,
): Promise<void> {
	const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": USER_AGENT,
		},
		body: new URLSearchParams({
			chat_id: chatId,
			text,
			disable_web_page_preview: "true",
		}),
	});

	if (!response.ok) {
		const body = await response.text();
		throw new Error(`Telegram send failed: ${response.status} ${body}`);
	}
}
