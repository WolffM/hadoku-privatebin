import { defineConfig } from 'vitest/config';

// The JSON report is what CI's report-tests step reads: every test's outcome
// and time, into the fleet test store (hadoku_site
// docs/planning/unified-test-reporting-2026-11-23.md). Keep reporters HERE:
// a `--reporter` on the command line replaces this list and drops the report.
export default defineConfig({
	test: {
		// The fleet's CI budget (hadoku_site#774): a claw stalled under load runs a
		// 150 ms test past 5 s, so CI waits 30 s; locally the defaults still catch a hang.
		testTimeout: process.env.CI ? 30_000 : 5_000,
		hookTimeout: process.env.CI ? 30_000 : 10_000,
		include: ['src/**/*.test.ts'],
		reporters: ['default', 'json'],
		outputFile: { json: 'reports/vitest.json' },
	},
});
