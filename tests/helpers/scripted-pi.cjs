'use strict';
// Pi with a model that gives prepared answers; everything else is as in the app.

const path = require('node:path');
const pi = require('../../local/src/services/ai/providers/pi-runtime.service');

/** `responses`, one for each call: the text of an answer, or a function that gets pi-ai and returns what its faux
 *  provider takes. `driver` stands in for pi-runtime.service. */
async function scriptedPi(responses, { tokensPerSecond } = {}) {
    const { agentPkg, aiPkg, Type } = await pi.loadPi();
    const faux = aiPkg.fauxProvider({ models: [{ id: 'small', contextWindow: 200000, maxTokens: 30000 }], tokensPerSecond });
    faux.setResponses(responses.map(answer => (typeof answer === 'string' ? aiPkg.fauxAssistantMessage(answer) : answer(aiPkg))));
    async function prepareRuntime({ piHome }) {
        const runtime = await agentPkg.ModelRuntime.create({
            authPath: path.join(piHome, 'auth.json'), modelsPath: path.join(piHome, 'models.json'),
            modelsStorePath: path.join(piHome, 'models-store.json'), refreshOnCreate: false, allowModelNetwork: false
        });
        runtime.registerNativeProvider(faux.provider);
        return { agentPkg, aiPkg, Type, runtime, modelObj: faux.getModel(), chosen: { id: 'small', thinkingLevel: 'off' }, runtimeProviderId: 'faux' };
    }
    const prepared = create => (id, piHome, options) => create(id, piHome, { ...options, prepareRuntime });
    return {
        agentPkg,
        driver: {
            ...pi, listModelsForUser: undefined, resolveModelLimits: undefined, status: async () => 'pi:oauth',
            createPromptRunner: prepared(pi.createPromptRunner), createPromptRunnerPool: prepared(pi.createPromptRunnerPool)
        }
    };
}

module.exports = { scriptedPi };
