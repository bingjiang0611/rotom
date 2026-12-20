/**
 * Qoder provider surface on the real product session. Split out of smoke-runtime.mjs
 * so each maintenance script stays inside the commit size budget.
 */
export function assertQoderSurface({ assert, modelRuntime, qoder, session, environment = process.env }) {
	assert.equal(qoder?.tools.size, 0, "Qoder provider must not change the tool surface");
	const qoderEnabled = environment.ROTOM_QODER !== "0";
	assert.equal(Boolean(modelRuntime.getModel("qoder", "ultimate")), qoderEnabled, "Qoder registration must default on with an explicit opt-out");
	if (qoderEnabled) {
		const auth = modelRuntime.getProvider("qoder").auth;
		const browserAuth = (environment.ROTOM_QODER_AUTH ?? "browser") === "browser";
		assert.equal(Boolean(auth.oauth), browserAuth);
		assert.equal(Boolean(auth.apiKey), !browserAuth);
		assert.equal(modelRuntime.getModel("qoder", "kmodel_latest")?.reasoning, true, "validated IDs must resolve before account discovery for explicit selection/resume");
		assert.equal(qoder.commands.has("qoder-models"), false);
		assert.equal(qoder.commands.has("qoder-credits"), true);
	} else {
		assert.equal(qoder.commands.has("qoder-models"), false);
		assert.equal(qoder.commands.has("qoder-credits"), false);
	}
	assert.equal(session.model.provider, "runtime-smoke-faux", "Qoder must not change the selected model");
}
