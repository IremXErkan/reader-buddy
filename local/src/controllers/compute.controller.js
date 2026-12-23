'use strict';

const { httpError, isSafeBookId } = require('../utils/http-error');
const { sendError } = require('../middleware/error.middleware');
const { PIPELINE_VERSION } = require('../../text-layer/pipeline.mjs');
const { t } = require('../utils/locale');

function createComputeController({ books, textLayerJobs, textLayers, pdfPathFor }) {
    const leaseTokenOf = req => req.get('X-Compute-Lease') || req.body?.leaseToken;
    const textLayerLease = req => textLayerJobs.getLease(req.params.id, leaseTokenOf(req), 'compute');

    function computeQueue() {
        const queued = textLayerJobs.overview('compute').map(entry => ({
            ...entry, title: books.get(entry.bookId)?.title || entry.bookId
        }));
        const totals = { pending: 0, processing: 0, completed: 0, failed: 0 };
        for (const book of queued) for (const key of Object.keys(totals)) totals[key] += book.counts[key];
        return { books: queued, totals };
    }

    function claimJob(req, res) {
        try {
            const job = textLayerJobs.claim('compute');
            if (!job) return res.status(204).end();
            res.json({
                id: job.id,
                bookId: job.bookId,
                tier: job.tier,
                language: job.language || 'auto',
                pages: job.pages,
                sourceVersion: job.sourceVersion,
                pipelineVersion: PIPELINE_VERSION,
                leaseToken: job.leaseToken,
                leaseSeconds: job.leaseSeconds,
                inputUrl: `/api/compute/text-layer/jobs/${job.id}/input`
            });
        } catch (error) { sendError(res, error); }
    }

    function downloadInput(req, res) {
        try {
            const job = textLayerLease(req);
            const book = books.get(job.bookId);
            if (!book) throw httpError(410, 'The book was deleted.');
            res.set('Cache-Control', 'no-store');
            res.sendFile(pdfPathFor(book));
        } catch (error) { sendError(res, error); }
    }

    function reportProgress(req, res) {
        try {
            const token = leaseTokenOf(req);
            textLayerJobs.getLease(req.params.id, token, 'compute');
            res.json(textLayerJobs.progress(req.params.id, token, 'compute', req.body?.progress));
        } catch (error) { sendError(res, error); }
    }

    function submitPartial(req, res) {
        try {
            const job = textLayerLease(req);
            const book = books.get(job.bookId);
            if (!book) throw httpError(410, 'The book was deleted.');
            textLayers.addPartial(book, job, req.body || {});
            res.json({ ok: true });
        } catch (error) { sendError(res, error); }
    }

    async function completeJob(req, res) {
        try {
            const body = req.body || {};
            if (!body.plan || !Array.isArray(body.plan.pages) || !body.report || typeof body.report !== 'object') {
                throw httpError(400, 'Send { leaseToken, plan, report } from text-layer/cli.mjs --plan.');
            }
            textLayers.dropPartial(req.params.id);
            const job = await textLayerJobs.complete(req.params.id, leaseTokenOf(req), 'compute', async leased => {
                const book = books.get(leased.bookId);
                if (!book) throw httpError(410, 'The book was deleted.');
                try {
                    await textLayers.saveResult(book, leased, { plan: body.plan, report: body.report });
                } catch (error) {
                    if (error.statusCode === 410) throw error;
                    if (!error.statusCode || error.statusCode >= 500) console.error('Text-layer result could not be saved:', error);
                    throw httpError(422, error.message || t('server.planNotSaved'));
                }
            });
            res.json(job);
        } catch (error) { sendError(res, error); }
    }

    function failJob(req, res) {
        try {
            const body = req.body || {};
            if (typeof body.error !== 'string' || (body.requeue !== undefined && typeof body.requeue !== 'boolean')) {
                throw httpError(400, 'A worker error string and optional boolean requeue are required.');
            }
            const job = textLayerJobs.fail(req.params.id, leaseTokenOf(req), 'compute', body.error, body.requeue === true);
            textLayers.dropPartial(req.params.id);
            res.json(job);
        } catch (error) { sendError(res, error); }
    }

    function getQueue(req, res) {
        try { res.json(computeQueue()); } catch (error) { sendError(res, error); }
    }

    function retryQueue(req, res) {
        try {
            const bookId = req.body?.bookId;
            if (bookId !== undefined && !isSafeBookId(bookId)) throw httpError(400, t('server.badBookId'));
            const retried = textLayerJobs.retryFailed('compute', bookId);
            res.json({ retried, ...computeQueue() });
        } catch (error) { sendError(res, error); }
    }

    return { claimJob, downloadInput, reportProgress, submitPartial, completeJob, failJob, getQueue, retryQueue };
}

module.exports = { createComputeController };
