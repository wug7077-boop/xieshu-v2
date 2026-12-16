import { Service } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { basename } from 'node:path';
import { compareScenarios } from '@xieshu-v2/experiment-trace';
import { deliveryScenarioBehavior } from '@xieshu-v2/experiment-trace/scenario-behavior';
import { projectLayerTrace } from '@xieshu-v2/experiment-trace/layers';
import { projectTemporalEventEvidence } from './delivery-event.mjs';
import { summaryLayerTrace } from './summary.mjs';
import { withExperimentStatus } from './experiment-presentation.mjs';
import { createCatalog } from './catalog.mjs';
import { mountDeliveryRecords } from './delivery-records.mjs';

export const name = 'xieshu-v2-experiment-records';
export const Config = Schema.object({
  repository: Schema.string().required(),
  roots: Schema.array(Schema.string()).required(),
  signoffRoot: Schema.string(),
  statePath: Schema.string(),
  temporalAddress: Schema.string(),
  statePath: Schema.string(),
});

// Timeline evidence is fetched for the selected scenario through the layers endpoint.
function navigationProjection(projection) {
  if (!projection) return null;
  return {
    verdict: projection.verdict,
    steps: (projection.steps ?? []).map(({ stage, outcome, eventId, scheduledEventId, iteration }) =>
      ({ stage, outcome, eventId, scheduledEventId, iteration })),
  };
}

export default class ExperimentRecords extends Service {
  static Config = Config;
  constructor(ctx, config) {
    super(ctx, 'experimentRecords');
    this.catalog = createCatalog(config);
    // Preserve the original service entry point for existing callers.
    this.deliveries = mountDeliveryRecords(ctx, config);
  }
  list() {
    return this.catalog.list();
  }
  async read(key) {
    const run = await this.catalog.read(key);
    if (run.manifest.workflow !== 'deliveryCoreV2') return run;
    const scenarios = run.manifest.sides?.candidate?.scenarios ?? {};
    const scenarioBehaviors = Object.fromEntries(Object.entries(scenarios).flatMap(([scenario, projection]) => {
      const behavior = deliveryScenarioBehavior(scenario, projection);
      return behavior ? [[scenario, behavior]] : [];
    }));
    return {...run, scenarioBehaviors};
  }
  async compare(leftKey, rightKey, scenario) {
    const [left, right] = await Promise.all([
      this.read(leftKey),
      this.read(rightKey),
    ]);
    const rows = (run) => run.manifest.sides?.candidate?.scenarios ?? {};
    const previous = Object.hasOwn(rows(left), scenario)
      ? rows(left)[scenario]
      : null;
    const current = Object.hasOwn(rows(right), scenario)
      ? rows(right)[scenario]
      : null;
    if (!previous && !current)
      throw Object.assign(new Error('两轮均无此场景'), { status: 404 });
    return {
      previous,
      current,
      comparison: compareScenarios(previous, current),
    };
  }
  async compareAll(leftKey, rightKey) {
    const [left, right] = await Promise.all([
      this.read(leftKey),
      this.read(rightKey),
    ]);
    const previous = left.manifest.sides?.candidate?.scenarios ?? {};
    const current = right.manifest.sides?.candidate?.scenarios ?? {};
    const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
    return {
      scenarios: Object.fromEntries([...keys].map((key) => {
        const a = Object.hasOwn(previous, key) ? previous[key] : null;
        const b = Object.hasOwn(current, key) ? current[key] : null;
        return [key, {
          previous: navigationProjection(a),
          current: navigationProjection(b),
          comparison: compareScenarios(a, b),
        }];
      })),
    };
  }
  async layers(key, side, scenario) {
    if (!['base', 'candidate'].includes(side))
      throw Object.assign(new Error('未知的对照侧'), { status: 404 });
    const run = await this.read(key);
    const scenarios = run.manifest.sides?.[side]?.scenarios ?? {};
    if (!Object.hasOwn(scenarios, scenario))
      throw Object.assign(new Error('此轮没有该场景'), { status: 404 });
    const projection = scenarios[scenario];
    if (run.source === 'local' && projection.captureFile != null) {
      try {
        const capture = await this.catalog.capture(key, side, scenario);
        const trace = projectLayerTrace({
          ...capture,
          scenario,
          environment: run.manifest.environment,
        });
        if (['history', 'cli', 'writer'].includes(trace.coverage)) {
          return withExperimentStatus({
            ...trace,
            source: 'capture',
            evidenceFile: `${side}/${basename(projection.captureFile)}`,
            eventEvidence: trace.coverage === 'history' ? projectTemporalEventEvidence(capture.history) : {},
          });
        }
      } catch (error) {
        // Integrity errors must be visible. Only a missing local capture can use archived evidence.
        if (error.status !== 404) throw error;
      }
    }
    if (
      ['history','cli','writer'].includes(projection.layerTrace?.coverage) &&
      Array.isArray(projection.layerTrace.rows)
    ) {
      return withExperimentStatus({ ...projection.layerTrace, source: 'recorded-trace' });
    }
    return withExperimentStatus(summaryLayerTrace(projection));
  }
  event(key, side, scenario, eventId) {
    return this.catalog.event(key, side, scenario, eventId);
  }
}
