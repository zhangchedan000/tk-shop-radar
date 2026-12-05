'use strict';
// Measure actual CDP-to-DOM mouse coordinates in the current emulated viewport.
// Calibration only moves the pointer; it does not press, click, scroll or change emulation.
async function inputTab(tab) {
  const tree = await tab.send('Page.getFrameTree');
  const world = await tab.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'tkshop-input-' + Date.now() });
  const contextId = world.executionContextId;
  async function ev(expression) {
    const r = await tab.send('Runtime.evaluate', { expression, contextId, returnByValue: true });
    if (r.exceptionDetails) throw new Error('input_calibration_js');
    return r.result.value;
  }
  await ev('self.__tkInput={last:null};self.__tkInput.listener=e=>{self.__tkInput.last={x:e.clientX,y:e.clientY}};document.addEventListener("mousemove",self.__tkInput.listener,true);({w:innerWidth,h:innerHeight})');
  let a,b,p,q;
  try {
    const size = await ev('({w:innerWidth,h:innerHeight})');
    p = {x:Math.max(20,Math.min(80,size.w/4)),y:Math.max(20,Math.min(120,size.h/4))};
    q = {x:p.x+Math.min(120,size.w/3),y:p.y+Math.min(160,size.h/3)};
    await tab.send('Input.dispatchMouseEvent',{type:'mouseMoved',...p,button:'none',buttons:0,pointerType:'mouse'});
    a = await ev('self.__tkInput.last');
    await tab.send('Input.dispatchMouseEvent',{type:'mouseMoved',...q,button:'none',buttons:0,pointerType:'mouse'});
    b = await ev('self.__tkInput.last');
  } finally {
    await ev('document.removeEventListener("mousemove",self.__tkInput.listener,true);delete self.__tkInput;true').catch(()=>{});
  }
  if(!a||!b) throw new Error('input_calibration_no_events');
  const gx=(b.x-a.x)/(q.x-p.x), gy=(b.y-a.y)/(q.y-p.y);
  if(!Number.isFinite(gx)||!Number.isFinite(gy)||gx<0.25||gx>4||gy<0.25||gy>4) throw new Error('input_calibration_invalid');
  const ox=a.x-gx*p.x, oy=a.y-gy*p.y;
  return {
    inputMapping:{gainX:gx,gainY:gy,offsetX:ox,offsetY:oy},
    send(method,params={}) {
      if(method==='Input.dispatchMouseEvent' && Number.isFinite(params.x) && Number.isFinite(params.y)) {
        params={...params,x:(params.x-ox)/gx,y:(params.y-oy)/gy};
      }
      if(method==='Input.dispatchTouchEvent' && Array.isArray(params.touchPoints)) {   // 手指坐标按同样的比例换算
        params={...params,touchPoints:params.touchPoints.map(t=>({...t,x:(t.x-ox)/gx,y:(t.y-oy)/gy}))};
      }
      return tab.send(method,params);
    }
  };
}
module.exports={inputTab};
