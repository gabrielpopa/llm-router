import test from 'node:test';
import assert from 'node:assert/strict';
import {classify} from './tasks.mjs';

test('classify chat tasks from the latest user text, independent of Pi tools and system prompts',()=>{
  const examples=[
    ['coding','Write a function to validate a date'],
    ['coding','Help me fix this Python traceback'],
    ['simple','What is the capital of Italy?'],
    ['simple','Hello!'],
    ['translation','Translate the following code comments into Italian'],
    ['translation','Traduci questo testo in inglese'],
    ['translation','Tradu în limba română'],
    ['reasoning','Prove that the sum of two even integers is even.'],
    ['reasoning','What is 53 * 12?'],
    ['general','Write a bedtime story about a lighthouse.']
  ];
  for(const [type,text] of examples){
    const body={tools:[{type:'function'}],messages:[{role:'system',content:'You write Python code'},
      {role:'user',content:'Translate this'}, {role:'user',content:[{type:'text',text}]},
      {role:'assistant',content:'debug errors'}, {role:'tool',content:'image_url'}]};
    assert.equal(classify(body).type,type,text);
  }
  assert.equal(classify({messages:[]}).type,'general');
  assert.equal(classify({reasoning_effort:'high'}).type,'reasoning');
  for(const type of ['image_url','input_image']){
    assert.equal(classify({messages:[{role:'user',content:[{type}]},{role:'user',content:'Translate this'}]}).type,'vision');
  }
});
