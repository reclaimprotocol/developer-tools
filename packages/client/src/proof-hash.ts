import { keccak_256 } from '@noble/hashes/sha3.js'
import { canonicalJson as canonical } from './canonical.ts'
import { bytesToHex } from './encoding.ts'
import type { HashRequirement, ReclaimRequestProof } from './proof-types.ts'

export interface HttpProofParams {
	url: string
	method: string
	body?: string
	responseMatches: Array<{
		type?: string
		value?: string
		invert?: boolean
		isOptional?: boolean
	}>
	responseRedactions: Array<{
		xPath?: string
		jsonPath?: string
		regex?: string
		hash?: string
	}>
}

export interface ProofRequestSpec extends HttpProofParams {
	urlType: string
	bodySniff: { enabled: boolean, template: string }
	required?: boolean
	multiple?: boolean
	templateParams?: string[]
	templateParamsMode?: 'separate' | 'merge'
}

/**
 * Exact canonical HTTP-provider hashes, one per subset of the optional
 * matches, as the legacy js-sdk computes them. The count doubles with each
 * optional match, so verification doesn't use this on recipes: see
 * `hashRequirementsFromSpecs`.
 */
export function hashProofClaimParams(params: HttpProofParams): string[] {
	return canonicalProofParams(params).map(keccakHex)
}

export function getHashFromProof(
	proof: ReclaimRequestProof,
	hasNoPii = false,
): string[] {
	if(hasNoPii) {
		const context = JSON.parse(
			proof.claimData.context,
		) as Record<string, unknown>
		if(typeof context.providerHash !== 'string' || !context.providerHash) {
			throw new Error('Provider hash must be present in proof context')
		}

		return [context.providerHash]
	}

	const parsed: unknown = JSON.parse(proof.claimData.parameters)
	if(!isHttpProofParams(parsed)) {
		throw new Error('Proof has no HTTP provider params to hash')
	}

	// The attestor refuses `isOptional`, so a proof hashes as one subset: all
	// of its entries. An unsigned proof claiming optional matches must not
	// make hashing expand.
	return [hashSubset(parsed, parsed.responseMatches, parsed.responseRedactions)]
}

/**
 * Every hash a proof of `request` may have, as the legacy js-sdk computes it.
 * Exponential in the optional matches: prefer `hashRequirementsFromSpecs`.
 */
export function hashRequestSpec(request: ProofRequestSpec): HashRequirement {
	return {
		value: hashProofClaimParams({
			...request,
			body: request.bodySniff.enabled ? request.bodySniff.template : '',
		}),
		required: request.required,
		multiple: request.multiple,
	}
}

export function hashRequirementsFromSpecs(
	requestData: ProofRequestSpec[],
	allowedInjectedRequestData: ProofRequestSpec[],
	proofs: ReclaimRequestProof[],
): HashRequirement[] {
	const templates = expandTemplates(
		allowedInjectedRequestData,
		templateParametersFromProofs(proofs),
	)
	const submitted = proofs.flatMap((proof) => {
		const params = submittedParams(proof)
		return params ? [params] : []
	})
	// Rather than hashing every subset of the optional entries (which doubles
	// with each one), each request accepts its full form plus the form of
	// every submitted proof that is a valid subset of it.
	return [...requestData, ...templates].map((spec) => ({
		value: [...new Set([
			hashSubset(
				{ ...spec, body: specBody(spec) },
				spec.responseMatches,
				spec.responseRedactions,
			),
			...submitted.flatMap((params) => subsetHash(spec, params) ?? []),
		])],
		required: spec.required,
		multiple: spec.multiple,
	}))
}

/**
 * The hash of `proof`'s form of `spec`, or undefined when the proof isn't one.
 *
 * Clients keep the recipe's order and only leave entries out. A match may be
 * left out when it is optional. A redaction may be left out when the match at
 * its index is optional or missing: some clients drop the pair, others only
 * the match. Matches and redactions are aligned separately, each in
 * O(recipe entries × proof entries).
 *
 * A redaction with no regex in the recipe also accepts the regex the in-app
 * SDK writes into it, built from the match at the same index. Every other
 * field must be equal. URL, method and body are compared by the hash.
 */
function subsetHash(spec: ProofRequestSpec, params: SubmittedParams) {
	const matches = isOrderedSubset(
		spec.responseMatches,
		params.responseMatches,
		(expected, actual) => sameEntry(matchForm(expected), matchForm(actual)),
		(index) => !!spec.responseMatches[index]?.isOptional,
	)
	const redactions = isOrderedSubset(
		spec.responseRedactions,
		params.responseRedactions,
		(expected, actual, index) => sameRedaction(
			expected,
			actual,
			spec.responseMatches[index],
			params.paramValues,
		),
		(index) => {
			const match = spec.responseMatches[index]
			return !match || !!match.isOptional
		},
	)
	if(!matches || !redactions) {
		return undefined
	}

	// The proof's own entries: they equal the recipe's, except for an accepted
	// in-app regex.
	return hashSubset(
		{ ...spec, body: specBody(spec) },
		params.responseMatches,
		params.responseRedactions,
	)
}

export function assertValidProofHashes(
	proofs: ReclaimRequestProof[],
	requirements: Array<string | HashRequirement>,
	hasNoPii = false,
) {
	const unmatched = new Map(proofs.map((proof, index) => (
		[index, getHashFromProof(proof, hasNoPii)]
	)))
	for(const raw of requirements) {
		const requirement = typeof raw === 'string' ? { value: raw } : raw
		const expected = (Array.isArray(requirement.value)
			? requirement.value
			: [requirement.value]).map(normalized)
		let found = false
		for(const [index, hashes] of unmatched) {
			if(!hashes.map(normalized).some((hash) => expected.includes(hash))) {
				continue
			}

			unmatched.delete(index)
			if(found && requirement.multiple === false) {
				throw new Error(
					`Proof by hash '${expected.join(',')}' is not allowed `
						+ 'to appear more than once',
				)
			}

			found = true
		}

		if(!found && requirement.required !== false) {
			throw new Error(
				`Proof by required hash '${expected.join(',')}' was not found`,
			)
		}
	}

	if(unmatched.size) {
		throw new Error(`${unmatched.size} extra proof(s) could not be validated`)
	}
}

function canonicalProofParams(params: HttpProofParams): string[] {
	const count = params.responseMatches.length
	const values: string[] = []
	for(let mask = 0; mask < 2 ** count; mask++) {
		let valid = true
		const matches: MatchForm[] = []
		const redactions: RedactionForm[] = []
		for(let index = 0; index < count; index++) {
			const match = params.responseMatches[index]
			const redaction = params.responseRedactions[index]
			if((mask & (1 << index)) === 0) {
				if(match && !match.isOptional) {
					valid = false
				}

				continue
			}

			if(match) {
				matches.push(matchForm(match))
			}

			if(redaction) {
				redactions.push(redactionForm(redaction))
			}
		}

		if(valid && matches.length) {
			values.push(canonicalForm(params, matches, redactions))
		}
	}

	return values.length ? values : [canonicalForm(params, [], [])]
}

function expandTemplates(
	templates: ProofRequestSpec[],
	parameters: Record<string, string[]>,
): ProofRequestSpec[] {
	const result: ProofRequestSpec[] = []
	for(const template of templates) {
		const names = template.templateParams ?? []
		if(!names.length) {
			result.push(template)
			continue
		}

		const present = names.filter((name) => parameters[name]?.length)
		if(present.length !== names.length) {
			if(template.required === false && !present.length) {
				continue
			}

			throw new Error('Not all template variables are present')
		}

		const length = parameters[names[0]].length
		if(!names.every((name) => parameters[name].length === length)) {
			throw new Error('Not all template variables have same length')
		}

		const expanded = Array.from({ length }, (_, index) => substitute(
			template,
			Object.fromEntries(names.map((name) => [name, parameters[name][index]])),
		))
		if(template.templateParamsMode !== 'merge') {
			result.push(...expanded)
			continue
		}

		result.push({
			...template,
			responseMatches: expanded.flatMap((item) => item.responseMatches),
			responseRedactions: expanded.flatMap((item) => item.responseRedactions),
		})
	}

	return result
}

function substitute(
	template: ProofRequestSpec,
	parameters: Record<string, string>,
): ProofRequestSpec {
	const replace = (value: string) => Object.entries(parameters).reduce(
		(result, [name, replacement]) => (
			result.split(`\${${name}}`).join(replacement)
		),
		value,
	)
	return {
		...template,
		responseMatches: template.responseMatches.map((match) => ({
			...match,
			value: replace(match.value ?? ''),
		})),
		responseRedactions: template.responseRedactions.map((redaction) => ({
			...redaction,
			xPath: replace(redaction.xPath ?? ''),
			jsonPath: replace(redaction.jsonPath ?? ''),
			regex: replace(redaction.regex ?? ''),
		})),
	}
}

function templateParametersFromProofs(proofs: ReclaimRequestProof[]) {
	const combined: Record<string, unknown> = {}
	for(const proof of proofs) {
		for(const raw of [proof.claimData.parameters, proof.claimData.context]) {
			try {
				const parsed = JSON.parse(raw) as Record<string, unknown>
				Object.assign(combined, parsed.paramValues, parsed.extractedParameters)
			} catch{
				// A proof without template parameters is valid.
			}
		}
	}

	const result: Record<string, string[]> = {}
	for(const [name, raw] of Object.entries(combined)) {
		let value = raw
		if(typeof value === 'string') {
			try {
				value = JSON.parse(value)
			} catch{ /* plain string */ }
		}

		if(Array.isArray(value) && value.length) {
			result[name] = value.map(String)
		}
	}

	return result
}

function isHttpProofParams(value: unknown): value is HttpProofParams {
	if(!value || typeof value !== 'object' || Array.isArray(value)) {
		return false
	}

	const params = value as Record<string, unknown>
	return typeof params.url === 'string'
		&& typeof params.method === 'string'
		&& ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(params.method)
		&& (
			params.body === null
			|| params.body === undefined
			|| typeof params.body === 'string'
		)
		&& Array.isArray(params.responseMatches)
		&& params.responseMatches.length > 0
		&& Array.isArray(params.responseRedactions)
}

function normalized(value: string) {
	return value.toLowerCase().trim()
}

/**
 * All OPRF transports prove the same provider-level intent: the selected
 * value is hidden behind an OPRF. Verification Clients may use the transport
 * they implement, so transport spelling must not change the provider hash.
 */
function normalizedRedactionHash(value: string | undefined) {
	return value === 'oprf' || value === 'oprf-mpc' || value === 'oprf-raw'
		? '_oprf'
		: value || undefined
}

type MatchForm = ReturnType<typeof matchForm>
type RedactionForm = ReturnType<typeof redactionForm>
type ResponseMatch = HttpProofParams['responseMatches'][number]
type ResponseRedaction = HttpProofParams['responseRedactions'][number]

interface SubmittedParams extends HttpProofParams {
	/** Public parameter values: the in-app SDK may write one into a regex. */
	paramValues: Record<string, string>
}

/** The fields of a match that its hash covers, with defaults applied. */
function matchForm(match: ResponseMatch) {
	return {
		value: match.value ?? '',
		type: match.type ?? 'contains',
		invert: match.invert || undefined,
	}
}

/** The fields of a redaction that its hash covers, with defaults applied. */
function redactionForm(redaction: ResponseRedaction) {
	return {
		xPath: redaction.xPath ?? '',
		jsonPath: redaction.jsonPath ?? '',
		regex: redaction.regex ?? '',
		hash: normalizedRedactionHash(redaction.hash),
	}
}

function canonicalForm(
	params: Pick<HttpProofParams, 'url' | 'method' | 'body'>,
	matches: MatchForm[],
	redactions: RedactionForm[],
) {
	return canonical({
		url: params.url ?? '',
		method: params.method ?? 'GET',
		body: params.body ?? '',
		responseMatches: matches,
		responseRedactions: redactions,
	})
}

/**
 * The hash of one form of a request: every given entry, with each redaction
 * paired by index with a match as the legacy js-sdk pairs them. Redactions
 * past the last match aren't covered.
 */
function hashSubset(
	params: Pick<HttpProofParams, 'url' | 'method' | 'body'>,
	matches: Array<ResponseMatch | null | undefined>,
	redactions: Array<ResponseRedaction | null | undefined>,
) {
	const forms = matches.flatMap((match) => match ? [matchForm(match)] : [])
	const paired = forms.length
		? matches.flatMap((_, index) => {
			const redaction = redactions[index]
			return redaction ? [redactionForm(redaction)] : []
		})
		: []
	return keccakHex(canonicalForm(params, forms, paired))
}

function keccakHex(serialized: string) {
	return '0x' + bytesToHex(keccak_256(new TextEncoder().encode(serialized)))
}

function specBody(spec: ProofRequestSpec) {
	return spec.bodySniff.enabled ? spec.bodySniff.template : ''
}

/** A proof's HTTP params, or undefined when they can't be read. */
function submittedParams(
	proof: ReclaimRequestProof,
): SubmittedParams | undefined {
	let parsed: unknown
	try {
		parsed = JSON.parse(proof.claimData.parameters)
	} catch{
		return undefined
	}

	if(
		!isHttpProofParams(parsed)
		|| !parsed.responseMatches.every(isObject)
		|| !parsed.responseRedactions.every(isObject)
	) {
		return undefined
	}

	const raw = 'paramValues' in parsed ? parsed.paramValues : undefined
	const paramValues = Object.fromEntries(
		Object.entries(isObject(raw) ? raw : {}).flatMap(([name, value]) => (
			typeof value === 'string' ? [[name, value]] : []
		)),
	)
	return { ...parsed, paramValues }
}

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether `actual` is `expected` with some entries left out, in order. An
 * entry may be left out only where `skippable` allows. Runs in
 * O(expected × actual), so no recipe size makes it expensive.
 */
function isOrderedSubset<T, U>(
	expected: T[],
	actual: U[],
	same: (expected: T, actual: U, index: number) => boolean,
	skippable: (index: number) => boolean,
) {
	// fits[j]: actual[j..] can be matched against expected[i..], for the
	// current i, filled from the end.
	let fits = Array.from({ length: actual.length + 1 }, (_, j) => (
		j === actual.length
	))
	for(let i = expected.length - 1; i >= 0; i--) {
		const next = fits
		fits = Array.from({ length: actual.length + 1 }, (_, j) => (
			(j < actual.length && same(expected[i], actual[j], i) && next[j + 1])
			|| (skippable(i) && next[j])
		))
	}

	return fits[0]
}

function sameEntry(expected: object, actual: object) {
	return canonical(expected) === canonical(actual)
}

/**
 * Whether a proof's redaction is the recipe's. A recipe redaction with no
 * regex also accepts the regex the in-app SDK builds from the match at the
 * same index, to pull parameter values out of the response.
 */
function sameRedaction(
	expected: ResponseRedaction,
	actual: ResponseRedaction,
	match: ResponseMatch | undefined,
	paramValues: Record<string, string>,
) {
	const want = redactionForm(expected)
	const got = redactionForm(actual)
	if(sameEntry(want, got)) {
		return true
	}

	return !want.regex
		&& !!match
		&& sameEntry({ ...want, regex: got.regex }, got)
		&& isInAppSelectionRegex(got.regex, match, paramValues)
}

/**
 * Whether `regex` is one the in-app SDK writes into a regex-less redaction
 * (`convertTemplateToRegex` in reclaim-inapp-sdk): a regex match's own value,
 * or the match's value with regex characters escaped and each `{{name}}`
 * replaced by `(.*?)`, `(.*)` or the parameter's public value. The SDK
 * inserts the value unescaped.
 */
function isInAppSelectionRegex(
	regex: string,
	match: ResponseMatch,
	paramValues: Record<string, string>,
) {
	if(match.type === 'regex') {
		return regex === (match.value ?? '')
	}

	const template = (match.value ?? '').replace(/[[\]()*+?.,\\^$|#]/g, '\\$&')
	const slots = [...template.matchAll(/\{\{(.*?)\}\}/g)]
	const literals = template.split(/\{\{.*?\}\}/)
	// Every position the regex may have reached so far. A slot's options are
	// fixed strings, so this stays linear in the regex for each slot.
	let positions = regex.startsWith(literals[0]) ? [literals[0].length] : []
	for(const [index, slot] of slots.entries()) {
		const value = paramValues[slot[1]]
			?? paramValues[slot[1].replace(/\\(.)/g, '$1')]
		const options = ['(.*?)', '(.*)', ...(value === undefined ? [] : [value])]
		const literal = literals[index + 1]
		positions = [...new Set(positions.flatMap((position) => options.flatMap(
			(option) => regex.startsWith(option + literal, position)
				? [position + option.length + literal.length]
				: [],
		)))]
	}

	return positions.includes(regex.length)
}
