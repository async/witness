import { describe, expect, test } from 'vitest';
import { editTouchesFile } from '../src/evidence.ts';
import type { EditReceipt } from '../src/types.ts';

function editReceipt(file: string, absolutePath: string): EditReceipt {
	return {
		id: 'edit-1',
		file,
		files: [
			{
				file,
				absolutePath,
				before: 'before',
				after: 'after',
				change: { kind: 'function' },
				restored: null,
			},
		],
		seq: 1,
		at: '2026-07-03T00:00:00.000Z',
	};
}

describe('edit evidence matching', () => {
	test('matches Vite file paths that use a different absolute root spelling', () => {
		const edit = editReceipt(
			'src/player.ts',
			'/workspace/project/.tmp/witness-browser-a/src/player.ts',
		);

		expect(
			editTouchesFile(edit, '/home/runner/work/project/.tmp/witness-browser-a/src/player.ts'),
		).toBe(true);
		expect(
			editTouchesFile(edit, '/home/runner/work/project/.tmp/witness-browser-a/src/other.ts'),
		).toBe(false);
		expect(
			editTouchesFile(
				edit,
				'/home/runner/work/project/.tmp/witness-browser-a/other/src/player.ts',
			),
		).toBe(false);
	});
});
