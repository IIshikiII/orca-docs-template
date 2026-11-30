// Synthetic Codex records shared by offline and desktop acceptance runs.
import {randomUUID} from 'node:crypto'
import {mkdir,writeFile} from 'node:fs/promises'
import {join} from 'node:path'

export const fixtureDay = '2022-02-03'
export async function writeOracle({directory, main, other, parent = randomUUID(), child = randomUUID()}) {
  await mkdir(directory,{recursive:true})
  const marker = 'Synthetic-private-body-' + randomUUID()
  const start = Date.parse(fixtureDay + 'T12:00:00Z')
  const row = (sec,type,payload) => ({timestamp:new Date(start+sec*1000).toISOString(),type,payload})
  const turn = (sec,id) => row(sec,'event_msg',{type:'task_started',turn_id:id})
  const usage = (sec,thread_id,turn_id,response_id,input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens=0) =>
    row(sec,'token_usage_record',{thread_id,turn_id,response_id,usage:{input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens,total_tokens:input_tokens+output_tokens}})
  const content = (sec,role,text) => row(sec,'response_item',{type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]})
  const read = (sec,id,file,text) => [row(sec,'response_item',{type:'function_call',name:'read_file',call_id:id,arguments:JSON.stringify({path:file})}),
    row(sec+1,'response_item',{type:'function_call_output',call_id:id,output:text})]
  const parentRows = [
    row(0,'session_meta',{id:parent,cwd:main,model:'gpt-4o',base_instructions:{text:'Local test system instructions.'}}),
    turn(1,'broad-turn'),content(2,'user',marker+' Read the project instructions and check the index; /clear here is quoted.'),
    row(3,'response_item',{type:'additional_tools',tools:[{name:'read_file',description:'Read a project file',parameters:{type:'object'}}]}),
    row(4,'response_item',{type:'message',role:'developer',internal_chat_message_metadata_passthrough:{content_item_kinds:['agents_md.project']},content:[{type:'input_text',text:'Project-specific instructions for this fixture.'}]}),
    ...read(5,'read-a','AGENTS.md','Fixture project instructions.'),
    ...read(7,'read-b','docs/architecture/overview.md','Fixture architecture overview.'),
    usage(10,parent,'broad-turn','first',1000,200,100,40),
    row(11,'event_msg',{type:'collab_agent_spawn_end',turn_id:'broad-turn',new_agent_thread_id:child,status:'completed'}),
    row(15,'compacted',{message:'Fixture summary. The request continues.',replacement_history:[],before_tokens:1000,after_tokens:500}),
    content(16,'assistant','Check complete.'),usage(17,parent,'broad-turn','second',500,100,80),
    row(18,'event_msg',{type:'context_cleared',id:'executed-clear'}),
    turn(20,'next-turn'),content(21,'user','Check the index again.'),content(22,'assistant','Done.'),usage(23,parent,'next-turn','third',250,0,20)
  ]
  const childRows = [row(11,'session_meta',{id:child,cwd:other,source:{subagent:{thread_spawn:{parent_thread_id:parent,parent_turn_id:'broad-turn'}}}}),
    turn(12,'child-turn'),content(12,'user','Check one file.'),content(13,'assistant','Checked.'),usage(14,child,'child-turn','child-call',300,0,50)]
  const files = []
  for (const [id,rows] of [[parent,parentRows],[child,childRows]]) {
    const name = join(directory,'rollout-2022-02-03T12-00-00-'+id+'.jsonl')
    await writeFile(name,rows.map(JSON.stringify).join('\n')+'\n',{flag:'wx',mode:0o600})
    files.push(name)
  }
  return {parent,child,files,marker,from:start,to:start+24000}
}
