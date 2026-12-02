export const MAX_OUTPUT_CHARS = 24_000;
export const DEFAULT_DIFF_STAT_LIMIT = 60;
export const MAX_PROCESS_BYTES = 32 * 1024 * 1024;
export const PROCESS_TIMEOUT_MS = 15_000;
export const MAX_WALK_ENTRIES = 60_000;
export const BINARY_SNIFF_BYTES = 8_192;
export const MAX_DOC_BYTES = 256 * 1024;
export const MAX_UNTRACKED_SNIFF_BYTES = 2 * 1024 * 1024;

export const SKIP_DIRS = new Set([
	".git",
	".hg",
	".svn",
	".cache",
	".ccache",
	".vs",
	".idea",
	"node_modules",
	"out",
	"build",
	"dist",
	"target",
	"__pycache__",
	".venv",
	"venv",
	"cmake-build-debug",
	"cmake-build-release",
	".clice",
]);

/** Repository metadata is never project content, even under includeIgnored. */
export const ALWAYS_SKIP_DIRS = new Set([".git", ".hg", ".svn"]);

export const CODE_EXTENSIONS = new Set([
	"cpp",
	"cc",
	"cxx",
	"c",
	"h",
	"hpp",
	"hh",
	"cs",
	"ts",
	"tsx",
	"js",
	"jsx",
	"py",
	"rs",
	"go",
	"java",
	"kt",
	"swift",
	"m",
	"mm",
	"rb",
	"php",
	"lua",
	"sh",
	"ps1",
	"sql",
	"proto",
	"cmake",
]);
