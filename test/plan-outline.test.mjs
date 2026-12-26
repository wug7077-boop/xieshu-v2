import {test} from 'node:test';
import assert from 'node:assert/strict';
import {outlineTree,readingIndex} from '../packages/communication/client/plan-outline.js';

test('章节从三级标题起、跳级和回到同级时，各自归到最近的父标题',()=>{
  const entries=[3,4,6,5,4,5,3,2].map((level,target)=>({level,title:'重复标题',target}));
  const shape=nodes=>nodes.map(n=>[n.target,shape(n.children)]);
  assert.deepEqual(shape(outlineTree(entries)),[
    [0,[[1,[[2,[]],[3,[]]]],[4,[[5,[]]]]]],[6,[]],[7,[]],
  ]);
  assert.deepEqual(outlineTree([]),[]);
});

test('实施 Spec 逐项导航只把验收项放在对应的章节下',()=>{
  const entries=['目标','验收条件','AC1','AC3','本次排除'].map(title=>({
    title,level:title.startsWith('AC')?3:2,
  }));
  const tree=outlineTree(entries);
  assert.deepEqual(tree.map(n=>n.title),['目标','验收条件','本次排除']);
  assert.deepEqual(tree[1].children.map(n=>n.title),['AC1','AC3']);
});

test('长文阅读位置覆盖首屏、标题交界和末章，单次滚动只测量少量位置',()=>{
  assert.equal(readingIndex(0,()=>assert.fail(),0),-1);
  for(const [position,expected] of [[-30,0],[0,0],[199,1],[200,2],[799999,4095]]) {
    let measured=0;
    assert.equal(readingIndex(4096,i=>{measured++;return i*100;},position),expected);
    assert.ok(measured<=13);
  }
});
