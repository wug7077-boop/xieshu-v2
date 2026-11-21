import { Service } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { createLocalExperiment } from './local-experiment.mjs';

export const name = 'xieshu-v2-experiment-runner';
export const Config = Schema.object({ repository: Schema.string().required() });

export default class ExperimentRunner extends Service {
  static Config = Config;

  constructor(ctx, config) {
    const launcher = createLocalExperiment(config.repository);
    super(ctx, 'experimentRunner');
    this.start = launcher.start;
    this.status = launcher.status;
    ctx.effect(() => launcher.dispose);
  }
}
