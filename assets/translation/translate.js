'use strict';

// All model data and the inference worker are packaged with the app.
const pair = {from: 'en', to: 'ru'};
const pending = new Map();
let sequence = 0, worker, ready;

function rpc(name, args, transfer = []) {
    return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, {resolve, reject});
        worker.postMessage({id, name, args}, transfer);
    });
}

async function bytes(name) {
    const response = await fetch(name);
    if (!response.ok) throw Error('Missing local model');
    return response.arrayBuffer();
}

async function initialize() {
    worker = new Worker('translator-worker.js');
    worker.onmessage = ({data}) => {
        const request = pending.get(data.id);
        if (!request) return;
        pending.delete(data.id);
        if (data.error) request.reject(Error(data.error.message));
        else request.resolve(data.result);
    };
    worker.onerror = () => {
        for (const request of pending.values()) request.reject(Error('Worker failed'));
        pending.clear();
    };
    await rpc('initialize', [{useNativeIntGemm: false, cacheSize: 0}]);
    const [model, shortlist, vocab] = await Promise.all(['model.bin','lex.bin','vocab.bin'].map(bytes));
    await rpc('loadTranslationModel', [pair, {model, shortlist, vocabs: [vocab]}], [model, shortlist, vocab]);
}

window.translatePhrase = async function(id, text) {
    try {
        if (!ready) ready = initialize();
        await ready;
        const [response] = await rpc('translate', [{models: [pair], texts: [
            {text, html: false, qualityScores: false}
        ]}]);
        const result = response.target.text.trim();
        if (!result) throw Error('Empty translation');
        TranslationHost.result(id, result);
    } catch (error) {
        if (worker) worker.terminate();
        ready = null;
        TranslationHost.failure(id);
    }
};
