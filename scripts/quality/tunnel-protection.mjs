// Reviewed Git blobs from the tunnel worktree. Keep an unreviewed revision
// visible as a gap; a familiar filename or test title is insufficient.
const runtime = 'test/device-runtime-opcua.test.js';
const feedback = 'test/device-runtime-opcua-control.test.js';
export function registerOpcuaProtection(catalog, files) {
  const scenario = id => catalog.behaviors.find(row=>row.id === id);
  if (files.get(runtime) === '1b2f7e13b176bd79b7b4e799468c7d968133fa7f') {
    Object.assign(scenario('opcua.compatibility'),{version:2,
      expect:'沿用 981badc 的驱动注册字段，无工作台描述也能采样，指令成功后按原命令号和会话回执。'});
    Object.assign(scenario('opcua.missing-service'),{version:2,
      expect:'缺少 webServer 或数据源服务时不开放操作。服务补齐后仅注册一次，撤销时移除路由，恢复后可用且不影响其他驱动。'});
    catalog.cases.push({
      id:'opcua.legacy-registration',level:'L1',file:runtime,behaviorIds:['opcua.compatibility'],
      name:'OPC UA 旧版注册契约无需工作台描述即可采样并按原命令号回执',
    },{
      id:'opcua.service-recovery',level:'L1',file:runtime,behaviorIds:['opcua.missing-service'],
      name:'OPC UA 依赖缺失时不开放操作，服务补齐、撤销及恢复时只注册一次',
    });
  }
  if (files.get(feedback) === '1e650b1e6d340d77db5576bca094c95f660f4b88') {
    const {componentIds,interfaces,feature} = scenario('opcua.simulation');
    catalog.behaviors.push({
      id:'opcua.feedback',version:1,feature,title:'多路反馈回采',variant:'recovery',defect:'5ba3141',
      expect:'显式配置动作模板的仿真设备应接受命令并回采多路反馈，同构的监测设备仍只读。',
      componentIds:[...componentIds],interfaces:[...interfaces],
    });
    catalog.cases.push({
      id:'opcua.feedback-command',level:'L1',file:feedback,behaviorIds:['opcua.feedback'],
      name:'仿真控制：多路反馈按动作同步回采，未选动作的同构自定义设备保持只读',
    });
    catalog.assemblies.push({id:'opcua-feedback',host:'Cordis',profile:'OPC UA 多路反馈测试',
      componentIds:[...componentIds],paths:['test/helpers/device-runtime-fixture.js',feedback]});
  }
}
