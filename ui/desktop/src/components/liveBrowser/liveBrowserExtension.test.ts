// Modified for Local AI Desktop: refresh credentials even when the endpoint port is reused.
import { beforeEach, expect, it, vi } from 'vitest';
const calls=vi.hoisted(()=>({get:vi.fn(),add:vi.fn(),remove:vi.fn(),enable:vi.fn()}));
vi.mock('../../acp/extensions',()=>({getConfiguredExtensions:calls.get,addConfigExtension:calls.add,removeConfigExtension:calls.remove,setConfigExtensionEnabled:calls.enable}));
import { ensureLiveBrowserExtension } from './liveBrowserExtension';
beforeEach(()=>{vi.clearAllMocks();});
it('replaces a stale bearer at the same URI after owner retirement',async()=>{
 calls.get.mockResolvedValue({extensions:[{type:'streamable_http',name:'local-ai-live-browser',uri:'http://127.0.0.1:1234/mcp',headers:{authorization:'Bearer old-fixture'},enabled:true,configKey:'fixture'}]});
 await ensureLiveBrowserExtension({url:'http://127.0.0.1:1234',token:'new-fixture'});
 expect(calls.remove).toHaveBeenCalledWith('fixture');
 expect(calls.add).toHaveBeenCalledWith(expect.objectContaining({headers:{authorization:'Bearer new-fixture'}}),true);
});
it('leaves unchanged Host registration intact when URI and key match',async()=>{
 calls.get.mockResolvedValue({extensions:[{type:'streamable_http',name:'local-ai-live-browser',uri:'http://127.0.0.1:1234/mcp',headers:{Authorization:'Bearer same-fixture'},enabled:true,configKey:'fixture'}]});
 await ensureLiveBrowserExtension({url:'http://127.0.0.1:1234',token:'same-fixture'});
 expect(calls.add).not.toHaveBeenCalled();expect(calls.remove).not.toHaveBeenCalled();
});
it('upserts the managed config without leaving a gap between removal and registration',async()=>{
 const name='local-ai-live-browser';
 calls.get.mockResolvedValue({extensions:[{type:'streamable_http',name,uri:'http://127.0.0.1:33199/mcp',enabled:true,configKey:name}]});
 await ensureLiveBrowserExtension({url:'http://127.0.0.1:39171',token:'new-fixture'});
 expect(calls.remove).not.toHaveBeenCalled();
 expect(calls.add).toHaveBeenCalledWith(expect.objectContaining({uri:'http://127.0.0.1:39171/mcp'}),true);
});
