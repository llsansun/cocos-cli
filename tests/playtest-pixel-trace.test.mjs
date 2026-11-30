import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { beginWebGL2PointTrace } from '../static/playtest/pixel-trace.mjs';

// Protocol/state-restoration tests only. Fake pixels do not establish graphics
// correctness; a separate real WebGL2 fixture verifies actual color transitions.
function context() {
    class FakeGL {
        drawArrays(...args) { return this.command(args); }
        drawElements(...args) { return this.command(args); }
        drawArraysInstanced(...args) { return this.command(args); }
        drawElementsInstanced(...args) { return this.command(args); }
        clear(...args) { return this.command(args); }
        blitFramebuffer(...args) { return this.command(args); }
        command(args) { this.calls.push({args,receiver:this}); if (this.commandError) throw this.commandError; return 'original-return'; }
        getParameter(key) { return key === this.READ_BUFFER ? this.readBuffers.get(this.state.get(this.READ_FRAMEBUFFER_BINDING)) : this.state.get(key); }
        bindFramebuffer(target,value) { assert.equal(target,this.READ_FRAMEBUFFER); this.state.set(this.READ_FRAMEBUFFER_BINDING,value); }
        bindBuffer(target,value) { assert.equal(target,this.PIXEL_PACK_BUFFER); this.state.set(this.PIXEL_PACK_BUFFER_BINDING,value); }
        pixelStorei(key,value) { this.state.set(key,value); }
        readBuffer(value) { this.readBuffers.set(this.state.get(this.READ_FRAMEBUFFER_BINDING),value); }
        checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; }
        isContextLost() { return this.lost; }
        isEnabled() { return false; }
        readPixels(x,y,w,h,format,type,out) {
            ++this.readCalls;
            assert.deepEqual([w,h],[1,1]);
            assert.equal(this.state.get(this.READ_FRAMEBUFFER_BINDING),null);
            assert.equal(this.getParameter(this.READ_BUFFER),this.BACK);
            assert.equal(this.state.get(this.PIXEL_PACK_BUFFER_BINDING),null);
            assert.deepEqual([this.PACK_ALIGNMENT,this.PACK_ROW_LENGTH,this.PACK_SKIP_ROWS,this.PACK_SKIP_PIXELS].map(k=>this.state.get(k)),[1,0,0,0]);
            if (!this.silentReadFailure) out.set(this.rgba);
        }
    }
    const gl=new FakeGL();
    for(const key of ['READ_FRAMEBUFFER','READ_FRAMEBUFFER_BINDING','DRAW_FRAMEBUFFER_BINDING','PIXEL_PACK_BUFFER','PIXEL_PACK_BUFFER_BINDING','PACK_ALIGNMENT','PACK_ROW_LENGTH','PACK_SKIP_ROWS','PACK_SKIP_PIXELS','READ_BUFFER','BACK','FRAMEBUFFER_COMPLETE','RGBA','UNSIGNED_BYTE','BLEND','BLEND_SRC_RGB','BLEND_DST_RGB','BLEND_SRC_ALPHA','BLEND_DST_ALPHA'])gl[key]=key;
    gl.COLOR_BUFFER_BIT=0x4000;
    const readFramebuffer={original:'read'},packBuffer={original:'pack'};
    gl.state=new Map([[gl.READ_FRAMEBUFFER_BINDING,readFramebuffer],[gl.DRAW_FRAMEBUFFER_BINDING,null],[gl.PIXEL_PACK_BUFFER_BINDING,packBuffer],[gl.PACK_ALIGNMENT,8],[gl.PACK_ROW_LENGTH,12],[gl.PACK_SKIP_ROWS,2],[gl.PACK_SKIP_PIXELS,3]]);
    gl.readBuffers=new Map([[readFramebuffer,'COLOR_ATTACHMENT0'],[null,'NONE']]);
    gl.calls=[];gl.readCalls=0;gl.lost=false;gl.rgba=[34,197,94,255];
    gl.canvas={getBoundingClientRect:()=>({left:10,top:20,width:100,height:50})};gl.drawingBufferWidth=200;gl.drawingBufferHeight=100;
    const initialState=new Map(gl.state),initialReadBuffers=new Map(gl.readBuffers);
    return{gl,initialState,initialReadBuffers};
}
const begin=({gl},extra={})=>beginWebGL2PointTrace({gl,points:[{id:'button',x:35,y:45}],frameTag:{frame:7},...extra});

test('forwards exact calls/receiver/results, reads one pixel, restores all read/pack state and freezes data',()=>{
    const h=context(),original=h.gl.drawElements,controller=begin(h);
    assert.equal(h.gl.drawElements(4,6,5123,12),'original-return');
    const report=controller.finish();
    assert.equal(h.gl.drawElements,original);
    assert.deepEqual(h.gl.calls[0].args,[4,6,5123,12]);assert.equal(h.gl.calls[0].receiver,h.gl);
    assert.deepEqual(h.gl.state,h.initialState);assert.deepEqual(h.gl.readBuffers,h.initialReadBuffers);
    assert.deepEqual(report.points[0].framebufferPx,{x:50,y:49});
    assert.deepEqual(report.events[0].samples[0],{id:'button',status:'ok',rgba:[34,197,94,255],changed:null});
    assert.equal(report.coverage.componentAttribution,false);assert.equal(report.coverage.gpuTiming,false);
    assert.throws(()=>{report.events[0].samples[0].rgba[0]=0;},TypeError);
});

test('retains ordered measured transitions without claiming source ownership',()=>{
    const h=context(),controller=begin(h);
    h.gl.drawArrays(4,0,3);h.gl.rgba=[79,179,116,255];h.gl.drawElements(4,6,5123,0);
    const report=controller.finish();
    assert.equal(report.events[1].samples[0].changed,true);
    assert.deepEqual(report.events[1].samples[0].previousRGBA,[34,197,94,255]);
    assert.deepEqual(report.events[1].samples[0].rgba,[79,179,116,255]);
    assert.equal(report.events[1].sourceKind,'observed-webgl2-command');
});

test('skips offscreen commands and non-color clears instead of treating them as default framebuffer writes',()=>{
    const h=context(),controller=begin(h);
    h.gl.state.set(h.gl.DRAW_FRAMEBUFFER_BINDING,{});h.gl.drawArrays(4,0,3);
    h.gl.state.set(h.gl.DRAW_FRAMEBUFFER_BINDING,null);h.gl.clear(0x100);
    const report=controller.finish();
    assert.equal(h.gl.readCalls,0);
    assert.equal(report.events[0].samples[0].reason,'offscreen-command');
    assert.equal(report.events[1].samples[0].reason,'clear-without-color-buffer');
});

test('preserves the original command exception and does not add another argument coercion',()=>{
    const h=context(),error=new Error('original GL call exception'),controller=begin(h);
    h.gl.commandError=error;assert.throws(()=>h.gl.drawElements(4,6,5123,0),value=>value===error);
    h.gl.commandError=null;let coerced=0;h.gl.clear({valueOf(){++coerced;return h.gl.COLOR_BUFFER_BIT;}});
    const report=controller.finish();
    assert.equal(coerced,0);assert.equal(report.events[0].samples[0].reason,'command-threw');
    assert.equal(report.events[1].samples[0].reason,'command-arguments-unavailable');
});

test('marks silent failed reads, changed surfaces and out-of-canvas points unavailable',()=>{
    const h=context(),controller=begin(h,{points:[{id:'inside',x:35,y:45},{id:'outside',x:1000,y:1000}]});
    h.gl.silentReadFailure=true;h.gl.drawArrays(4,0,3);
    h.gl.canvas.getBoundingClientRect=()=>({left:11,top:20,width:100,height:50});h.gl.drawArrays(4,0,3);
    const report=controller.finish();
    assert.equal(report.events[0].samples[0].reason,'readback-not-confirmed');
    assert.equal(report.events[0].samples[1].reason,'point-outside-canvas');
    assert.equal(report.events[1].samples[0].reason,'canvas-geometry-changed');
});

test('bounds retained events/commands, auto-restores at the cap and rejects overlapping captures',()=>{
    const h=context(),original=h.gl.drawArrays,controller=begin(h,{maxEvents:2,maxCommands:3});
    assert.throws(()=>begin(h),/already active/);
    for(let i=0;i<4;i++)h.gl.drawArrays(4,0,3);
    const report=controller.finish();
    assert.equal(h.gl.drawArrays,original);assert.equal(report.reason,'command-limit');assert.equal(report.status,'partial');
    assert.equal(report.commandsObserved,3);assert.equal(report.eventsDropped,1);assert.deepEqual(report.events.map(e=>e.sequence),[2,3]);
});

test('does not overwrite a later foreign instrumentation wrapper on cleanup',()=>{
    const h=context(),controller=begin(h),wrapped=h.gl.drawElements;
    const foreign=function(...args){return wrapped.apply(this,args);};h.gl.drawElements=foreign;
    const report=controller.finish();assert.equal(h.gl.drawElements,foreign);
    assert.deepEqual(report.restorationConflicts,['drawElements']);assert.equal(report.status,'partial');
    const before=h.gl.readCalls;assert.equal(h.gl.drawElements(4,6,5123,0),'original-return');assert.equal(h.gl.readCalls,before);
});

test('restores hooks on timeout and rejects unsafe request sizes',async()=>{
    const h=context(),original=h.gl.drawArrays,controller=begin(h,{timeoutMs:1});await delay(10);
    assert.equal(h.gl.drawArrays,original);assert.equal(controller.finish().reason,'capture-timeout');
    for(const options of [{points:[]},{maxEvents:33},{maxCommands:257},{timeoutMs:0}])assert.throws(()=>begin(h,options));
});
