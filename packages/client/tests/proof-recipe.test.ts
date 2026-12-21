import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	type BuilderProofRecipe,
	getHashFromProof,
	type HttpProofParams,
	proofHashesFromBuilderRecipe,
	type ReclaimRequestProof,
} from '../src/index.ts'

type Request = BuilderProofRecipe['requests'][number]

const URL = 'https://example.com/api'

describe('proofHashesFromBuilderRecipe', () => {
	it('accepts any subset of 30 optional matches, quickly', () => {
		// Shaped like a provider with ten tracks of three optional fields each.
		const fields = Array.from({ length: 30 }, (_, i) => `field${i}`)
		const request: Request = {
			url: URL,
			method: 'POST',
			credentials: 'include',
			responseMatches: [
				{ type: 'contains', value: '"list"', isOptional: false },
				...fields.map((name) => ({
					type: 'contains' as const,
					value: `"${name}":"{{${name}}}"`,
					isOptional: true,
				})),
			],
			responseRedactions: [
				{ jsonPath: '$.list' },
				...fields.map((name) => ({
					jsonPath: `$.${name}`,
					regex: `"${name}":"(?<${name}>[^"]+)"`,
				})),
			],
		}
		const keep = [0, 1, 2, 7, 19, 30]
		const submitted = proof({
			url: URL,
			method: 'POST',
			responseMatches: keep.map((i) => request.responseMatches![i]),
			responseRedactions: keep.map((i) => request.responseRedactions![i]),
		})

		const started = performance.now()
		assertAccepted(request, submitted)
		assert.ok(performance.now() - started < 1000)
	})

	it('accepts dropping an optional match but not its redaction', () => {
		const request = twoFieldRequest()
		assertAccepted(request, proof({
			url: URL,
			method: 'GET',
			responseMatches: [request.responseMatches![0]],
			responseRedactions: request.responseRedactions!,
		}))
	})

	it('rejects a proof that drops a required match or reorders entries', () => {
		const request = twoFieldRequest()
		const [required, optional] = request.responseMatches!
		const [first, second] = request.responseRedactions!
		assertRejected(request, proof({
			url: URL,
			method: 'GET',
			responseMatches: [optional],
			responseRedactions: [second],
		}))
		assertRejected(request, proof({
			url: URL,
			method: 'GET',
			responseMatches: [optional, required],
			responseRedactions: [second, first],
		}))
	})

	it('rejects a proof that drops the redaction of a required match', () => {
		const request = twoFieldRequest()
		assertRejected(request, proof({
			url: URL,
			method: 'GET',
			responseMatches: request.responseMatches!,
			responseRedactions: [request.responseRedactions![1]],
		}))
	})

	it('accepts the in-app SDK regex in a regex-less redaction', () => {
		const request: Request = {
			url: URL,
			method: 'GET',
			credentials: 'include',
			responseMatches: [
				{
					type: 'contains',
					value: '"login":"{{username}}"',
					isOptional: false,
				},
			],
			responseRedactions: [{ jsonPath: '$.user' }],
		}
		const withRegex = (regex: string, paramValues = {}) => proof({
			url: URL,
			method: 'GET',
			paramValues,
			responseMatches: request.responseMatches!,
			responseRedactions: [{ jsonPath: '$.user', regex }],
		})

		assertAccepted(request, withRegex('"login":"(.*?)"'))
		assertAccepted(request, withRegex('"login":"(.*)"'))
		assertAccepted(
			request,
			withRegex('"login":"octocat"', { username: 'octocat' }),
		)
		// A value the proof doesn't make public, or any other regex, is refused.
		assertRejected(request, withRegex('"login":"octocat"'))
		assertRejected(request, withRegex('.*'))
		assertRejected(request, withRegex('"login":"(.*?)".*'))
	})

	it('accepts a regex match\'s own value as the in-app regex', () => {
		const value = 'id=(?<id>\\d+)'
		const request: Request = {
			url: URL,
			method: 'GET',
			credentials: 'include',
			responseMatches: [{ type: 'regex', value, isOptional: false }],
			responseRedactions: [{ xPath: '//p' }],
		}
		const withRegex = (regex: string) => proof({
			url: URL,
			method: 'GET',
			responseMatches: request.responseMatches!,
			responseRedactions: [{ xPath: '//p', regex }],
		})
		assertAccepted(request, withRegex(value))
		assertRejected(request, withRegex('id=(\\d+)'))
	})

	it('keeps an explicit recipe regex exact', () => {
		const request = twoFieldRequest()
		const [match] = request.responseMatches!
		assertRejected(request, proof({
			url: URL,
			method: 'GET',
			responseMatches: [match],
			responseRedactions: [{ jsonPath: '$.name', regex: '"name":"(.*?)"' }],
		}))
	})
})

it('hashes a proof once however many matches claim to be optional', () => {
	const submitted = proof({
		url: URL,
		method: 'GET',
		responseMatches: Array.from({ length: 40 }, (_, i) => ({
			type: 'contains',
			value: `${i}`,
			isOptional: true,
		})),
		responseRedactions: [],
	})
	assert.equal(getHashFromProof(submitted).length, 1)
})

function twoFieldRequest(): Request {
	return {
		url: URL,
		method: 'GET',
		credentials: 'include',
		responseMatches: [
			{ type: 'contains', value: '"name":"{{name}}"', isOptional: false },
			{ type: 'contains', value: '"email":"{{email}}"', isOptional: true },
		],
		responseRedactions: [
			{ jsonPath: '$.name', regex: '"name":"(?<name>[^"]+)"' },
			{ jsonPath: '$.email', regex: '"email":"(?<email>[^"]+)"' },
		],
	}
}

function assertAccepted(request: Request, submitted: ReclaimRequestProof) {
	const [requirement] = requirementsFor(request, submitted)
	assert.ok([requirement.value].flat().includes(getHashFromProof(submitted)[0]))
}

function assertRejected(request: Request, submitted: ReclaimRequestProof) {
	const [requirement] = requirementsFor(request, submitted)
	assert.ok(
		![requirement.value].flat().includes(getHashFromProof(submitted)[0]),
	)
}

function requirementsFor(request: Request, submitted: ReclaimRequestProof) {
	return proofHashesFromBuilderRecipe({
		providerId: 'provider',
		resolvedVersion: '1.0.0',
		initialUrl: URL,
		requests: [request],
	}, [submitted])
}

function proof(
	params: HttpProofParams & { paramValues?: Record<string, string> },
): ReclaimRequestProof {
	return {
		identifier: '0x1',
		claimData: {
			provider: 'http',
			parameters: JSON.stringify(params),
			context: '{}',
			owner: '0x0000000000000000000000000000000000000001',
			timestampS: 1,
			identifier: '0x1',
			epoch: 1,
		},
		signatures: [],
		witnesses: [],
		extractedParameterValues: {},
	}
}
