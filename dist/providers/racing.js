// Candidate IDs are carried inside the signed public track ID. This keeps the
// resolver stateless across serverless instances while allowing stream fallback.
const CANDIDATE_PREFIX = 'racing:v1:';
const MAX_CANDIDATES = 6;
const MAX_UPSTREAM_ID_LENGTH = 256;
const MAX_CANDIDATE_PAYLOAD_LENGTH = 2300;
function encodeCandidates(candidates) {
    const unique = candidates
        .filter(candidate => /^[a-z0-9_-]{1,32}$/i.test(candidate.source) &&
        candidate.id.length > 0 &&
        candidate.id.length <= MAX_UPSTREAM_ID_LENGTH)
        .filter((candidate, index, all) => all.findIndex(item => item.source === candidate.source && item.id === candidate.id) === index)
        .slice(0, MAX_CANDIDATES);
    if (unique.length === 0)
        return '';
    const encoded = Buffer.from(JSON.stringify(unique), 'utf8').toString('base64url');
    if (encoded.length > MAX_CANDIDATE_PAYLOAD_LENGTH)
        return '';
    return `${CANDIDATE_PREFIX}${encoded}`;
}
function decodeCandidates(value) {
    if (!value.startsWith(CANDIDATE_PREFIX))
        return [];
    const encoded = value.slice(CANDIDATE_PREFIX.length);
    if (!encoded || encoded.length > MAX_CANDIDATE_PAYLOAD_LENGTH)
        return [];
    try {
        const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_CANDIDATES)
            return [];
        const candidates = [];
        for (const item of parsed) {
            if (!item || typeof item !== 'object')
                return [];
            const source = item.source;
            const id = item.id;
            if (typeof source !== 'string' || !/^[a-z0-9_-]{1,32}$/i.test(source) ||
                typeof id !== 'string' || !id || id.length > MAX_UPSTREAM_ID_LENGTH)
                return [];
            candidates.push({ source, id });
        }
        return candidates;
    }
    catch {
        return [];
    }
}
function trackKey(track) {
    return [
        track.title.trim().toLocaleLowerCase(),
        track.artist?.trim().toLocaleLowerCase() ?? '',
        track.album?.trim().toLocaleLowerCase() ?? '',
        Number.isFinite(track.duration) ? String(track.duration) : '',
    ].join('\u0000');
}
function usableStream(stream, requested) {
    if (!stream || stream.encrypted === true)
        return false;
    if (stream.manifest && !['none', 'hls', 'dash'].includes(stream.manifest))
        return false;
    try {
        const url = new URL(stream.url);
        if (url.protocol !== 'https:' || url.username || url.password)
            return false;
        const host = url.hostname.toLowerCase();
        if (host === 'arcod.xyz' || host.endsWith('.arcod.xyz'))
            return false;
        if (host === 'deplexo.com' || host.endsWith('.deplexo.com'))
            return false;
        // When LOSSLESS is requested, reject streams that explicitly identify
        // themselves as a lossy codec/quality. Unknown metadata is left unknown;
        // it must never be relabelled as verified lossless.
        if (requested === 'LOSSLESS') {
            const format = (stream.format ?? stream.container ?? '').toLowerCase();
            const codec = (stream.codec ?? '').toLowerCase();
            const quality = (stream.quality ?? '').toLowerCase();
            const clearlyLossy = /^(mp3|mpeg|aac|opus|ogg|wma)$/.test(format) ||
                /\b(mp3|mpeg|aac|opus|vorbis|wma)\b/.test(codec) ||
                /\b(high|low|lossy|mp3|aac|opus)\b/.test(quality);
            if (clearlyLossy)
                return false;
        }
        return true;
    }
    catch {
        return false;
    }
}
export class RacingProvider {
    sources;
    constructor(sources) {
        this.sources = sources;
    }
    async search(query, quality, atmos) {
        const results = await Promise.allSettled(this.sources.map(async (source) => ({
            source,
            tracks: await source.provider.search(query, quality, atmos),
        })));
        const merged = new Map();
        let fulfilled = 0;
        let lastError;
        for (const result of results) {
            if (result.status === 'rejected') {
                lastError = result.reason;
                continue;
            }
            fulfilled += 1;
            const { source, tracks } = result.value;
            for (const track of tracks) {
                if (!track || typeof track.upstreamId !== 'string' || !track.upstreamId.trim() ||
                    typeof track.title !== 'string' || !track.title.trim())
                    continue;
                const candidate = { source: source.name, id: track.upstreamId };
                if (!encodeCandidates([candidate]))
                    continue;
                const key = trackKey(track);
                const existing = merged.get(key);
                if (existing) {
                    existing.candidates.push(candidate);
                }
                else {
                    merged.set(key, { track: { ...track }, candidates: [candidate] });
                }
            }
        }
        if (fulfilled === 0 && lastError !== undefined)
            throw lastError;
        const output = [];
        for (const { track, candidates } of merged.values()) {
            const upstreamId = encodeCandidates(candidates);
            if (!upstreamId)
                continue;
            output.push({ ...track, upstreamId });
        }
        return output;
    }
    async getStream(trackId, quality, atmos) {
        const candidates = decodeCandidates(trackId);
        for (const candidate of candidates) {
            const source = this.sources.find(item => item.name === candidate.source);
            if (!source)
                continue;
            try {
                const stream = await source.provider.getStream(candidate.id, quality, atmos);
                if (usableStream(stream, quality))
                    return stream;
            }
            catch {
                // A failed provider must not prevent trying the next matching source.
            }
        }
        return null;
    }
}
export function createRacingProvider(qobuzdl, lastbabe, monochrome, deezer, eljohnzc, instable) {
    // Prefer the currently established Monochrome and LastBabe routes, then
    // try the other configured adapters. Search still queries all sources in parallel.
    const sources = [];
    if (monochrome)
        sources.push({ name: 'monochrome', provider: monochrome });
    sources.push({ name: 'lastbabe', provider: lastbabe });
    sources.push({ name: 'qobuzdl', provider: qobuzdl });
    if (deezer)
        sources.push({ name: 'deezer', provider: deezer });
    if (eljohnzc)
        sources.push({ name: 'eljohnzc', provider: eljohnzc });
    if (instable)
        sources.push({ name: 'instable', provider: instable });
    return new RacingProvider(sources);
}
