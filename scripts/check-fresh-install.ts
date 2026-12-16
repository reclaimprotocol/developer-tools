#!/usr/bin/env node

import assert from 'assert'
import { execFileSync } from 'child_process'
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

/**
 * Installs the agent the way plugin users get it: into an empty directory,
 * with no lockfile, so npm resolves every dependency to the newest version our
 * ranges allow. Our own CI installs from package-lock.json, so it can't see an
 * upstream release that breaks a fresh install (attestor-core 5.2.0 did).
 *
 *   node scripts/check-fresh-install.ts                    # pack this checkout
 *   node scripts/check-fresh-install.ts dist/*.tgz         # these tarballs
 *   node scripts/check-fresh-install.ts @reclaimprotocol/agent@latest
 *
 * It fails when a package that holds shared module state is installed more
 * than once, then runs one real proof on the live attestor. Pass `--no-proof`
 * to skip the proof.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Each of these keeps module-level state (tls holds the crypto backend) or
// must match across the agent, client and attestor-core. A second copy means
// one of them reads state nobody set up.
const SINGLE_COPY = [
	'@reclaimprotocol/tls',
	'@reclaimprotocol/attestor-core',
	'@reclaimprotocol/zk-symmetric-crypto',
	'@reclaimprotocol/client',
]
const PROOF_TIMEOUT_MS = 5 * 60 * 1000
const PROOF_SCRIPT = `
import { randomBytes } from 'crypto'
import { runAttestorProof } from '@reclaimprotocol/agent/proof'

const result = await runAttestorProof(
	{
		url: 'https://example.com/',
		method: 'GET',
		responseMatches: [{ type: 'contains', value: 'Example Domain' }],
		responseRedactions: [],
	},
	{},
	{ ownerPrivateKey: '0x' + randomBytes(32).toString('hex') },
)
console.log(JSON.stringify({ verified: result.verified, error: result.error }))
process.exit(result.verified ? 0 : 1)
`

main()

function main() {
	const args = process.argv.slice(2)
	const runProof = !args.includes('--no-proof')
	const dir = mkdtempSync(join(tmpdir(), 'reclaim-fresh-install-'))
	try {
		const specs = args.filter((a) => !a.startsWith('--'))
		if(!specs.length) {
			specs.push(...pack(dir))
		}

		writeFileSync(
			join(dir, 'package.json'),
			JSON.stringify({ name: 'fresh-install', private: true, type: 'module' }),
		)
		console.log(`Installing ${specs.join(', ')} with no lockfile…`)
		execFileSync(
			'npm',
			[
				'install',
				'--no-package-lock',
				'--no-audit',
				'--no-fund',
				...specs.map((s) => (s.endsWith('.tgz') ? resolve(s) : s)),
			],
			{ cwd: dir, stdio: 'inherit' },
		)

		const copies = findCopies(join(dir, 'node_modules'))
		for(const name of SINGLE_COPY) {
			const found = copies.get(name) ?? []
			const versions = found.map((c) => c.version).join(', ')
			console.log(`  ${name}: ${versions || 'not installed'}`)
			assert(
				found.length <= 1,
				`${name} is installed ${found.length} times:\n`
					+ found.map((c) => `  ${c.version} at ${c.path}`).join('\n')
					+ '\nAlign the version ranges so npm can install one copy.',
			)
		}

		if(runProof) {
			console.log('Running a proof on the live attestor…')
			writeFileSync(join(dir, 'proof.mjs'), PROOF_SCRIPT)
			execFileSync('node', ['proof.mjs'], {
				cwd: dir,
				stdio: 'inherit',
				timeout: PROOF_TIMEOUT_MS,
			})
		}

		console.log('Fresh install is healthy.')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/** Packs the client and agent from this checkout, which must be built. */
function pack(dest: string) {
	execFileSync(
		'npm',
		[
			'pack',
			'-w',
			'@reclaimprotocol/client',
			'-w',
			'@reclaimprotocol/agent',
			'--pack-destination',
			dest,
		],
		{ cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
	)
	return readdirSync(dest)
		.filter((f) => f.endsWith('.tgz'))
		.map((f) => join(dest, f))
}

/** Every installed copy of each package under `nodeModules`, by name. */
function findCopies(nodeModules: string) {
	const copies = new Map<string, { version: string, path: string }[]>()
	walk(nodeModules)
	return copies

	function walk(dir: string) {
		for(const entry of readdirSync(dir, { withFileTypes: true })) {
			if(!entry.isDirectory() || entry.name.startsWith('.')) {
				continue
			}

			if(entry.name.startsWith('@')) {
				const scope = join(dir, entry.name)
				for(const scoped of readdirSync(scope, { withFileTypes: true })) {
					if(scoped.isDirectory()) {
						visit(join(scope, scoped.name))
					}
				}

				continue
			}

			visit(join(dir, entry.name))
		}
	}

	function visit(pkgDir: string) {
		const manifest = readManifest(pkgDir)
		if(manifest) {
			const list = copies.get(manifest.name) ?? []
			list.push({ version: manifest.version, path: pkgDir })
			copies.set(manifest.name, list)
		}

		const nested = join(pkgDir, 'node_modules')
		if(readdirSafe(nested)) {
			walk(nested)
		}
	}
}

function readManifest(pkgDir: string) {
	try {
		const manifestPath = join(pkgDir, 'package.json')
		const { name, version } = JSON.parse(readFileSync(manifestPath, 'utf8'))
		return typeof name === 'string'
			? { name, version: String(version) }
			: undefined
	} catch{
		return undefined
	}
}

function readdirSafe(dir: string) {
	try {
		return readdirSync(dir).length > 0
	} catch{
		return false
	}
}
