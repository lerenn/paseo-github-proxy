import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy, type AppEntry, type Config } from "../shared/config";
import { ActivityLog } from "./activity";
import { AppExchangeError, AuthError, type FetchFn, type TokenSource } from "./auth";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { PR_STATE_QUERY } from "./mergequeue";
import { approvalSchema, digest, operationId, verifySource, type Approval } from "./publication-source";
import type { PublicationHost, PublicationIssuer, PublicationLease } from "./publication-host";
import { publicationStore, reviewedStore, stages } from "./publication-store";
import { RateLimitTracker } from "./ratelimit";
import { buildTools } from "./tools";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, {recursive:true, force:true});
});
const epoch = 1712345678000;
const date = "2024-01-02T03:04:05+01:00";

function setup(length = 0, file = "note.txt") {
  const d = mkdtempSync(join(tmpdir(), "publish-"));
  scratch.push(d);
  function git(args: string[], input = "", at = date) {
    return execFileSync("git", args, {cwd:d, input, encoding:"utf8", env:{
      PATH:process.env.PATH, HOME:d, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1", GIT_ALLOW_PROTOCOL:"",
      GIT_AUTHOR_NAME:"Example", GIT_COMMITTER_NAME:"Example", GIT_AUTHOR_EMAIL:"example@example.invalid",
      GIT_COMMITTER_EMAIL:"example@example.invalid", GIT_AUTHOR_DATE:at, GIT_COMMITTER_DATE:at,
    }}).trim();
  }
  git(["init", "-q", "--template="]);
  const parent = git(["commit-tree", git(["mktree"])], "Base\n");
  function create(content: string) {
    const blob = git(["hash-object", "-w", "--stdin"], content);
    const tree = git(["mktree"], "100644 blob " + blob + "\t" + file + "\n");
    const head = git(["commit-tree", tree, "-p", parent], "Reviewed\n");
    const source = execFileSync(process.execPath, [resolve("scripts/export-commit.mjs"), head], {
      cwd:d, env:{PATH:process.env.PATH}, stdio:["ignore","pipe","ignore"],
    });
    return {tree, head, source};
  }
  const small = create("abc");
  const {tree,head,source} = length ? create("x".repeat(length - small.source.length + 3)) : small;
  const approval: Approval = {
    version:1, custody:"isolated-durable-v1", action:"create-reviewed-topic", generation:"2".repeat(64),
    origin:"https://github.com", repo:"example/project", repositoryId:101,
    agentId:"caller", workspaceId:"workspace", appId:"11", installationId:"12",
    base:"main", parent, head, tree, topic:"feat/example", expected:"absent", bytes:source.length, sha256:digest(source),
    issuedAt:epoch-1, expiresAt:epoch+60000,
  };
  const id = operationId(approval);
  const roots = {approvals:join(d,"approvals"), ledger:join(d,"ledger"), journal:join(d,"journal")};
  const paths = {desc:join(roots.approvals,id,"descriptor.json"), source:join(roots.approvals,id,"source.json"),
    ledger:join(roots.ledger,id), journal:join(roots.journal,id)};
  for (const root of Object.values(roots)) {
    mkdirSync(join(root,id), {recursive:true, mode:0o700});
    chmodSync(join(root,id), 0o700);
  }
  function issue() {
    const raw = JSON.stringify(approvalSchema.parse(approval));
    writeFileSync(paths.desc, raw, {mode:0o600});
    writeFileSync(join(roots.approvals,id,"archive.json"),raw,{mode:0o600});
    for (const p of [paths.ledger,paths.journal]) writeFileSync(join(p,"ready"),digest(raw), {mode:0o600});
  }
  issue();
  writeFileSync(paths.source,source);
  const cfg: Config = {...defaultConfig(),activeSource:"app",fallbackOnRateLimit:false,allowedOwners:["example"],policy:presetPolicy("full")};
  const app: AppEntry = {id:"test",label:"test",organization:"example",owners:[],appId:"11",installationId:"12",default:false};
  const state = {
    beforeAdvance:()=>{}, mutation:undefined as unknown,
    onScan:(_s:string)=>{}, now:epoch, active:true, agentId:"caller", workspaceId:"workspace", topic:"", base:parent, rules:[] as unknown[],
    afterToken:() => {}, afterResponse:(_path:string) => {}, intercept:(_path:string,_status:number,_body:unknown) => {},
    status:0, link:"", sent:[] as string[], posts:[] as string[], tokens:0, redirects:[] as (string|undefined)[],
    response:undefined as unknown, out:[] as string[], frames:[] as number[],
  };
  const auth: TokenSource = {id:"app",configured:()=>true,token:async()=>{
    state.tokens++; state.afterToken(); return "inert";
  },invalidate:()=>{throw Error("unexpected refresh");}};
  const apps = {list:()=>state.active?[app]:[],source:()=>auth};
  const gh = {id:"gh" as const,configured:()=>{throw Error("unexpected fallback");},token:async()=>"",invalidate:()=>{}};
  // This inert transport uses local Git as an independent object oracle. No URL is opened.
  const fetch: FetchFn = async(url,init)=>{
    const path = new URL(url).pathname;
    const body = init.body && JSON.parse(init.body);
    const queueRead = path === "/graphql" && body?.query === PR_STATE_QUERY;
    const endpoint = queueRead ? "/queue" : path === "/graphql" ? path : path.slice("/repos/example/project".length);
    state.sent.push(endpoint);
    state.redirects.push(init.redirect);
    const branch = (name:string, sha:string) => ({ref:"refs/heads/"+name,object:{type:"commit",sha}});
    const commit = (sha:string) => ({sha,tree:{sha:tree},parents:[{sha:parent}]});
    let data:unknown;
    if (init.method === "POST" && !queueRead) state.posts.push(endpoint);
    const repo={id:101,full_name:"example/project",node_id:"project-node"};
    if (!endpoint) data={...repo,default_branch:"main",archived:false,disabled:false};
    else if (endpoint==="/pulls/7") data={number:7,state:"open",merged:false,draft:false,auto_merge:null,
      head:{repo,ref:approval.topic,sha:state.topic},base:{repo,ref:"main",sha:state.base}};
    else if (endpoint==="/branches/"+approval.topic) data={name:approval.topic,protected:false,commit:{sha:state.topic}};
    else if (queueRead) {
      expect(body.variables).toEqual({owner:"example",name:"project",number:7});
      data={data:{repository:{databaseId:101,nameWithOwner:repo.full_name,pullRequest:{
        number:7,state:"OPEN",merged:false,isDraft:false,autoMergeRequest:null,
        headRepository:{databaseId:101},headRefName:approval.topic,headRefOid:state.topic,
        baseRefName:"main",baseRefOid:state.base,isInMergeQueue:false,mergeQueueEntry:null,
      }}}};
    }
    else if (endpoint==="/graphql") {
      state.mutation=body;
      state.beforeAdvance();
      const {clientMutationId,refUpdates:[change]}=body.variables.input;
      if (!state.topic || change.beforeOid!==state.topic) data={errors:[{message:"stale"}]};
      else {
        state.topic=change.afterOid;
        data={data:{updateRefs:{clientMutationId}}};
      }
    }
    else if (endpoint.startsWith("/rules/")) data=state.rules;
    else if (endpoint.startsWith("/git/matching-refs/")) data=state.topic?[branch(approval.topic,state.topic)]:[];
    else if (endpoint==="/git/ref/heads/main") data=branch("main",state.base);
    else if (endpoint==="/git/trees/"+tree) data={sha:tree};
    else if (endpoint==="/git/trees") {
      const row=body.tree[0];
      const blob=git(["hash-object","-w","--stdin"], row.content);
      data={sha:git(["mktree"],row.mode+" blob "+blob+"\t"+row.path+"\n")};
    } else if (endpoint==="/git/commits") {
      data=commit(git(["commit-tree",body.tree,"-p",body.parents[0]],body.message,body.committer.date));
    } else if (endpoint==="/git/refs") {
      if (state.topic || body.ref!=="refs/heads/"+approval.topic || Object.keys(body).length!==2) throw Error("unsafe ref");
      state.topic=body.sha;
      data=branch(approval.topic,state.topic);
    } else if (endpoint==="/git/ref/heads/"+approval.topic) data=branch(approval.topic,state.topic);
    else if (endpoint==="/git/commits/"+head) data=commit(head);
    else throw Error("unexpected endpoint");
    const status=body && path!=="/graphql"?201:200;
    state.intercept(endpoint,status,data);
    return {status:state.status||status,headers:{get:n=>n==="link"?state.link||null:null},text:async()=>{
      state.afterResponse(endpoint);
      return JSON.stringify(state.response??data);
    }};
  };
  const signal=new AbortController(), life=new AbortController(), activity=new ActivityLog();
  // The issuer outlives each reconstructed tool registry. Independent of the native file journals.
  const row: ReturnType<PublicationIssuer["state"]> = {
    operation:id, binding:digest(JSON.stringify(approvalSchema.parse(approval))), spent:0, outcome:"unused",
  };
  const host = {
    begins:0, finishes:0, active:false, held:false, beforeFinish:()=>{},
    send: ((_url, request) => request.dispatch()) as PublicationLease["send"],
  };
  function restart(override?: PublicationHost | null) {
    const proxy=new GithubProxy({config:()=>cfg,apps,gh,fetch,cache:new ResponseCache(null),tracker:new RateLimitTracker(),activity});
    const now=()=>state.now;
    const store=publicationStore(roots,now,process.getuid!());
    const open=store.open;
    store.open=(key,inspection)=>{
      const record=open(key,inspection);
      const history=record.history;
      record.history=()=>{
        const rows=history();
        if(!inspection) state.onScan(rows.at(-1)??"");
        return rows;
      };
      return record;
    };
    const issuer: PublicationIssuer = {
      statusStore:store, state:()=>({...row}),
      begin(key,mode) {
        if (key!==id || host.active || host.held || (mode==="publish" && row.spent)) throw Error("held");
        store.open(key).confirm();
        host.begins++;
        host.active=true;
        if(mode==="publish") { row.spent=1; row.outcome="unknown"; }
        return {
          store,
          send:host.send,
          finish(answer) {
            host.finishes++;
            host.beforeFinish();
            host.active=false;
            if (mode==="publish" && answer?.last==="verified" && !host.held) row.outcome="verified";
            return {outcome:row.outcome==="verified"?"verified":"unknown",observation:answer?.observation};
          },
        };
      },
    };
    const binding = override === null ? undefined : override ?? {resolve:()=>issuer};
    const tool=buildTools({proxy,softRule:true,publisher:{store,issuer:binding,lifetime:life.signal,now}}).find(t=>t.name==="github_publish_commit")!;
    return async (action="publish",extra={})=>{
      const args={...(action==="preflight"?{}:{operation:id}),action,...extra};
      const frame=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:tool.name,arguments:args}})+"\n";
      const pipe=new PassThrough();
      pipe.end(frame);
      const received:Buffer=pipe.read();
      expect(digest(received)).toBe(digest(frame));
      const parsed=tool.input.parse(JSON.parse(received.toString()).params.arguments);
      const n=Buffer.byteLength(JSON.stringify(parsed));
      if(action==="publish")expect(n).toBe(99);
      expect(n).toEqual(Buffer.byteLength(JSON.stringify(args)));
      state.frames.push(Buffer.byteLength(frame));
      const result=await tool.execute(parsed,{agent:{id:state.agentId,workspaceId:state.workspaceId},signal:signal.signal} as never);
      state.out.push(result.text??"");
      return {error:!!result.isError,...JSON.parse(result.text!)};
    };
  }
  function standalone() {
    const now=()=>state.now;
    const legacy={approvals:join(d,"a"),ledger:join(d,"l"),journal:join(d,"j")};
    const publisher={store:publicationStore(legacy,now),reviewed:reviewedStore(join(d,"reviewed"),legacy,now),
      lifetime:life.signal,now};
    const proxy=new GithubProxy({config:()=>cfg,apps,gh,fetch,cache:new ResponseCache(null),tracker:new RateLimitTracker(),activity});
    const tool=buildTools({proxy,softRule:true,publisher}).find(t=>t.name==="github_publish_commit")!;
    const agent={id:state.agentId,workspaceId:state.workspaceId,cwd:d};
    const paseo={
      workspaces:{ref:()=>({refresh:async()=>({id:agent.workspaceId,workspaceDirectory:d})})},
      agents:{ref:()=>({refresh:async()=>({agent})})},
    };
    return async (args:object)=>{
      const result=await tool.execute(tool.input.parse(args),{agent,paseo,signal:signal.signal} as never);
      return {error:!!result.isError,...JSON.parse(result.text!)};
    };
  }
  return {state, paths, approval, source, roots,id, cfg, host, row, app, issue, signal, life, auth, apps, restart, run:restart(), activity,
    standalone,d};
}

function successor() {
  const f=setup();
  const {repo,repositoryId,topic,base,parent,tree,head,bytes,sha256}=f.approval;
  f.state.base="b".repeat(40);
  f.state.topic=parent;
  writeFileSync(join(f.d,".reviewed-"+sha256+".json"),f.source,{mode:0o600});
  const fastForward={pr:7,baseSha:f.state.base};
  const pins={repo,repositoryId,topic,base,parent,tree,head,bytes,sha256};
  const reviewed={...pins,fastForward};
  return {...f, pins, reviewed, publish:{action:"publish",reviewed}, call:f.standalone()};
}

describe("reviewed PR fast-forward",()=>{
  it("uses one exact non-force compare-and-swap and verifies the remote PR, ref and commit",async()=>{
    const f=successor(), s=f.state;
    const result=await f.call(f.publish);
    expect(result).toMatchObject({...f.reviewed,outcome:"verified",error:false});
    expect(s.posts).toEqual(["/git/trees","/git/commits","/graphql"]);
    expect(s.mutation).toEqual({query:expect.stringMatching(/updateRefs\(input: \$input\)/),variables:{input:{
      repositoryId:"project-node",clientMutationId:result.operation,refUpdates:[
        {name:"refs/heads/feat/example",beforeOid:f.pins.parent,afterOid:f.pins.head,force:false},
      ]}}});
    expect(s.redirects.every(x=>x==="error")).toBe(true);
    expect(s.sent.filter(p=>p==="/queue")).toHaveLength(4);
    for(const write of s.posts) expect(s.sent[s.sent.indexOf(write)-1]).toBe("/queue");
    expect(s.sent.slice(-5)).toEqual(["/pulls/7","/branches/feat/example","/git/ref/heads/feat/example","/git/commits/"+f.pins.head,"/queue"]);
    const status={action:"status",operation:result.operation};
    expect(await f.call(status)).toMatchObject({...f.reviewed,outcome:"verified"});
    expect(await f.standalone()(status)).toMatchObject({outcome:"unknown"});
    expect(result.operation).not.toBe(f.id);
    expect((await f.standalone()(f.publish)).error).toBe(true);
    expect(s.posts).toHaveLength(3);
  });
  it("leaves standalone creation separate and create-only",async()=>{
    const f=successor();
    f.state.topic="";
    f.state.base=f.pins.parent;
    expect(await f.call({action:"publish",reviewed:f.pins})).toMatchObject({operation:f.id,outcome:"verified"});
    expect(f.state.posts).toEqual(["/git/trees","/git/commits","/git/refs"]);
  });
  it.each(["fork","closed","default","protected","rules","missing","stale","base","policy"])("refuses %s before object writes",async reason=>{
    const f=successor(), s=f.state;
    if(reason==="policy") f.cfg.policy.rules=[{id:"deny",effect:"deny",actions:["update_pr"],repos:[f.pins.repo],reason:"held"}];
    if(reason==="rules") s.rules=[{}];
    if(reason==="missing") s.topic="";
    if(reason==="stale") s.topic="e".repeat(40);
    if(reason==="base") s.base="c".repeat(40);
    s.intercept=(path,_,data)=>{
      if(path==="/pulls/7" && reason==="fork") (data as {head:{repo:{id:number}}}).head.repo.id=999;
      if(path==="/pulls/7" && reason==="closed") Object.assign(data as object,{state:"closed"});
      if(!path && reason==="default") Object.assign(data as object,{default_branch:f.pins.topic});
      if(path.startsWith("/branches/") && reason==="protected") Object.assign(data as object,{protected:true});
    };
    expect((await f.call(f.publish)).error).toBe(true);
    expect(s.posts).toEqual([]);
    if(reason==="policy") expect(s.sent).toEqual([]);
  });
  it.each(["race","delete","partial","auth","lost","tree","pull"])("keeps a %s at the write or readback spent",async reason=>{
    const f=successor(), s=f.state;
    s.beforeAdvance=()=>{
      if(reason==="race") s.topic="d".repeat(40);
      if(reason==="delete") s.topic="";
    };
    s.intercept=(path,_,data)=>{
      if(path==="/graphql") {
        if(reason==="partial") Object.assign(data as object,{errors:[{}]});
        if(reason==="auth") s.status=401;
        if(reason==="lost") throw Error("lost response");
      }
      if(s.mutation && reason==="tree" && path.startsWith("/git/commits/")) Object.assign(data as object,{tree:{sha:"other"}});
      if(s.mutation && reason==="pull" && path==="/pulls/7") Object.assign(data as object,{state:"closed"});
    };
    const result=await f.call(f.publish);
    expect(result).toMatchObject({error:true,outcome:"unknown"});
    if(reason==="race" || reason==="delete") expect(s.topic).toBe(reason==="race"?"d".repeat(40):"");
    const count=s.sent.length;
    expect(await f.standalone()({action:"status",operation:result.operation})).toMatchObject({outcome:"unknown"});
    f.reviewed.fastForward.pr++;
    expect((await f.standalone()(f.publish)).error).toBe(true);
    expect(s.sent).toHaveLength(count);
    expect(s.posts).toEqual(["/git/trees","/git/commits","/graphql"]);
  });
  it.each(["queued","entry","flag","missing","partial","failed","repo","fork","pr","branch","head","base","late","readback"])(
    "holds an update on %s queue evidence and keeps the attempt spent",async reason=>{
      const f=successor(), s=f.state;
      let reads=0;
      s.intercept=(path,_,data)=>{
        if(path!=="/queue" || ++reads!==(reason==="readback"?4:reason==="late"?3:1)) return;
        const repo=(data as any).data.repository, pull=repo.pullRequest;
        switch(reason) {
          case "entry": pull.mergeQueueEntry={state:"QUEUED"}; break;
          case "flag": delete pull.isInMergeQueue; break;
          case "missing": delete pull.mergeQueueEntry; break;
          case "partial": Object.assign(data as object,{errors:[{}]}); break;
          case "failed": s.status=403; break;
          case "repo": repo.nameWithOwner="other/project"; break;
          case "fork": pull.headRepository.databaseId=102; break;
          case "pr": pull.number++; break;
          case "branch": pull.headRefName="feat/other"; break;
          case "head": pull.headRefOid="c".repeat(40); break;
          case "base": pull.baseRefOid="c".repeat(40); break;
          default: pull.isInMergeQueue=true;
        }
      };
      const result=await f.call(f.publish);
      expect(result).toMatchObject({error:true,phase:"queue",outcome:"unknown"});
      expect(s.posts).toHaveLength(reason==="readback"?3:reason==="late"?2:0);
      expect(s.topic).toBe(reason==="readback"?f.pins.head:f.pins.parent);
      const n=s.sent.length;
      expect((await f.standalone()(f.publish)).error).toBe(true);
      expect(s.sent).toHaveLength(n);
    });
  it("rejects sentinel IDs and never keys retries on a new successor",()=>{
    const f=successor();
    const target={...f.approval,fastForward:f.reviewed.fastForward};
    for (const key of ["head","parent"]) expect(()=>operationId({...target,[key]:"0".repeat(40)})).toThrow();
    expect(operationId({...target,head:"e".repeat(40)})).toBe(operationId(target));
    expect(operationId({...target,parent:target.head,head:"e".repeat(40)})).not.toBe(operationId(target));
  });
});

describe("reviewed topic publication",()=>{
  it.each([0,222172,374853])("publishes exact Git identities with bounded arguments for %i bytes",async size=>{
    const f=setup(size);
    const {state:s,approval:a}=f;
    expect(await f.run()).toMatchObject({error:false,outcome:"verified",head:a.head,tree:a.tree});
    expect(s.posts).toEqual(["/git/trees","/git/commits","/git/refs"]);
    expect(s.topic).toBe(a.head);
    expect(s.redirects.every(x=>x==="error")).toBe(true);
    expect(s.frames).toEqual([201]);
    if(size) expect(f.source.length).toBe(size);
    for(const dir of [f.paths.ledger,f.paths.journal]) expect(readdirSync(dir).sort()).toEqual([...stages].sort());
    const before=s.sent.length;
    expect(await f.restart()("status")).toMatchObject({outcome:"verified"});
    expect((await f.restart()()).error).toBe(true);
    expect(s.sent).toHaveLength(before);
    expect(await f.restart()("reconcile")).toMatchObject({observation:"matching-ref-and-commit"});
    expect(s.posts).toHaveLength(3);
  });
  it("only accepts two bounded fields",async()=>{
    const f=setup();
    await expect(f.run("publish",{path:"elsewhere"})).rejects.toThrow();
    await expect(f.run("publish",{operation:"../file"})).rejects.toThrow();
    await expect(f.run("reset")).rejects.toThrow();
    expect(f.state.sent).toHaveLength(0);
  });
  it.each(["caller","workspace","expiry","source","symlink","mode","head","parent","tree","installation","app","default-only",
    "fallback","gh","owner","write_file","create_branch","generic_api_write","read","generic_api_read","ticket","missing","generation","abort","unload"])(
    "stops before transport on %s", async reason=>{
      const f=setup(),s=f.state;
      switch(reason) {
        case "caller":s.agentId="other";break;
        case "workspace":s.workspaceId="other";break;
        case "expiry":s.now=f.approval.expiresAt;break;
        case "source":writeFileSync(f.paths.source,Buffer.alloc(f.source.length));break;
        case "symlink":rmSync(f.paths.source);symlinkSync(f.paths.desc,f.paths.source);break;
        case "mode":chmodSync(f.paths.desc,0o666);break;
        case "head":case "parent":case "tree": f.approval[reason]="1".repeat(40);f.issue();break;
        case "installation":f.app.installationId="13";break;
        case "app":s.active=false;break;
        case "default-only":f.app.organization="";f.app.default=true;break;
        case "fallback":f.cfg.fallbackOnRateLimit=true;break;
        case "gh":f.cfg.activeSource="gh";break;
        case "owner":f.cfg.allowedOwners=[];break;
        case "abort":f.signal.abort();break;
        case "unload":f.life.abort();break;
        case "missing":rmSync(join(f.paths.ledger,"ready"));break;
        case "ticket":writeFileSync(join(f.paths.journal,"ready"),"x");break;
        case "generation":f.approval.generation="a".repeat(64);writeFileSync(f.paths.desc,JSON.stringify(f.approval));break;
        default:f.cfg.policy.rules=[{id:"deny",effect:"deny",actions:[reason as "read"],repos:["example/project"],reason:"private reason"}];
      }
      expect((await f.run()).error).toBe(true);
      expect(s.sent).toHaveLength(0);
      expect(s.tokens).toBe(0);
      expect(s.out.join("")).not.toContain("private reason");
    });
  it("rejects prohibited paths even in a descriptor-bound export",()=>{
    const f=setup();
    for(const path of [".github/workflows/test.yml","../private","x/.GIT/config","foo\\bar",".gitmodules"]) {
      const bad=JSON.parse(f.source.toString());
      bad.files[0].path=path;
      const bytes=Buffer.from(JSON.stringify(bad));
      expect(()=>verifySource({...f.approval,bytes:bytes.length,sha256:digest(bytes)},bytes)).toThrow();
    }
  });
  it("rejects duplicated paths even with a matching digest",()=>{
    const f=setup();
    const bad=JSON.parse(f.source.toString());
    bad.files.push(bad.files[0]);
    const bytes=Buffer.from(JSON.stringify(bad));
    expect(()=>verifySource({...f.approval,bytes:bytes.length,sha256:digest(bytes)},bytes)).toThrow();
  });
  it.each(["app","policy","installation","cancellation","authorization","source-token","ledger"])("rechecks %s after token wait",async kind=>{
    const f=setup(),s=f.state;
    s.afterToken=()=>{
      if(s.tokens!==5)return;
      if(kind==="app")s.active=false;
      if(kind==="policy")f.cfg.policy=presetPolicy("read_only");
      if(kind==="installation")f.app.installationId="18";
      if(kind==="cancellation")f.signal.abort();
      if(kind==="authorization")rmSync(f.paths.desc);
      if(kind==="source-token")f.apps.source=()=>({...f.auth});
      if(kind==="ledger")rmSync(join(f.paths.ledger,"claim"));
    };
    expect((await f.run()).error).toBe(true);
    expect(s.sent).toHaveLength(4);
    expect(s.posts).toHaveLength(0);
  });
  it.each(["base","rules","topic","repository","pagination"])("rejects %s drift before ref creation",async kind=>{
    const f=setup(),s=f.state;
    s.intercept=endpoint=>{
      if(endpoint==="/git/commits"){
        if(kind==="base")s.base="f".repeat(40);
        if(kind==="rules")s.rules=[{type:"creation"}];
        if(kind==="topic")s.topic="e".repeat(40);
        if(kind==="pagination")s.link="next";
      }
      if(kind==="repository"&&s.posts.length===2&&!endpoint)s.response={id:202,full_name:"example/project",default_branch:"main",disabled:false,archived:false};
    };
    expect((await f.run()).error).toBe(true);
    expect(s.posts).toEqual(["/git/trees","/git/commits"]);
  });
  it.each([401,403,429,500,307,302,422])("stops on HTTP %i with no redirect or retry",async status=>{
    const f=setup(),s=f.state;
    s.intercept=endpoint=>{if(endpoint==="/git/trees"){s.status=status;s.response={message:"sensitive sentinel"};}};
    const out=await f.run();
    expect(out.error).toBe(true);
    expect(s.posts).toHaveLength(1);
    expect(s.sent).toHaveLength(5);
    expect(JSON.stringify([s.out,f.activity])).not.toContain("sensitive sentinel");
    expect((await f.restart()()).error).toBe(true);
    expect(s.sent).toHaveLength(5);
  });
  it.each(["trees","commits","refs"])("keeps an ambiguous %s send spent after restart",async endpoint=>{
    const f=setup(),s=f.state;
    s.intercept=p=>{if(p==="/git/"+endpoint)throw Error("sensitive transport text");};
    expect(await f.run()).toMatchObject({error:true,outcome:"unknown"});
    const count=s.sent.length;
    expect(await f.restart()("status")).toMatchObject({outcome:"unknown",stopped:{reason:"transport",delivery:"dispatch-intent"}});
    expect((await f.restart()()).error).toBe(true);
    expect(s.sent.length).toBe(count);
    s.intercept=()=>{};
    const observation=endpoint==="refs"?"matching-ref-and-commit":endpoint==="trees"?"matching-tree":"matching-commit";
    expect(await f.restart()("reconcile")).toMatchObject({outcome:"unknown",observation});
    expect(s.posts.filter(p=>p==="/git/"+endpoint)).toHaveLength(1);
    expect(JSON.stringify([s.out,f.activity])).not.toContain("sensitive transport text");
  });
  it("keeps the generation spent on journal loss and local restore",async()=>{
    const f=setup();
    const ticket=readFileSync(join(f.paths.journal,"ready"));
    expect((await f.run()).outcome).toBe("verified");
    for(const stage of stages)rmSync(join(f.paths.journal,stage));
    expect((await f.restart()()).error).toBe(true);
    writeFileSync(join(f.paths.journal,"ready"),ticket);
    expect((await f.restart()()).error).toBe(true);
    expect(f.state.posts).toHaveLength(3);
  });
  it("persists an uncertain timeout without the transport message",async()=>{
    const f=setup();
    f.state.intercept=p=>{if(p==="/git/trees")throw Object.assign(Error("sensitive"),{name:"TimeoutError"});};
    expect(await f.run()).toMatchObject({error:true,reason:"timeout",outcome:"unknown"});
    expect(await f.restart()("status")).toMatchObject({stopped:{phase:"tree",reason:"timeout"}});
    expect(readFileSync(join(f.paths.ledger,"stopped"),"utf8")).not.toContain("sensitive");
  });
  it("serializes concurrent claims",async()=>{
    const f=setup();
    const results=await Promise.all([f.run(),f.restart()()]);
    expect(results.filter(x=>x.error)).toHaveLength(1);
    expect(f.state.posts).toHaveLength(3);
  });
  it("publishes only from the verified in-memory bytes",async()=>{
    const f=setup();
    f.state.afterToken=()=>writeFileSync(f.paths.source,"replaced");
    expect(await f.run()).toMatchObject({outcome:"verified",head:f.approval.head});
  });
  it.each(["trees","commits","refs"])("stops at a mismatched %s response",async endpoint=>{
    const f=setup();
    f.state.intercept=p=>{if(p==="/git/"+endpoint) f.state.response={sha:"f".repeat(40)};};
    expect((await f.run()).error).toBe(true);
    expect(f.state.sent.at(-1)).toBe("/git/"+endpoint);
    expect((await f.restart()()).error).toBe(true);
    expect(f.state.sent.at(-1)).toBe("/git/"+endpoint);
  });
  it.each(["journal","ledger"])("refuses partial history after %s damage",async store=>{
    const f=setup();
    f.state.afterResponse=p=>{
      if(p==="/git/trees") rmSync(join(store==="journal"?f.paths.journal:f.paths.ledger,"tree-intent"));
    };
    expect((await f.run()).error).toBe(true);
    expect((await f.restart()()).error).toBe(true);
    expect(f.state.posts).toHaveLength(1);
  });
  it("does not accept a revoked final response",async()=>{
    const f=setup();
    f.state.afterResponse=p=>{if(p.startsWith("/git/commits/"))f.state.active=false;};
    expect((await f.run()).error).toBe(true);
    expect(f.state.posts).toHaveLength(3);
    expect(readdirSync(f.paths.ledger)).not.toContain("verified");
  });
});

describe("dispatch and receipt boundaries",()=>{
  for (const phase of ["tree","commit","ref"]) {
    it.each(["withdraw","expire","cancel","policy","binding"])("stops "+phase+" after final scan on %s",async cause=>{
      const f=setup(),s=f.state;
      let fired=false;
      s.onScan=stage=>{
        if(fired || stage!==phase+"-intent")return;
        fired=true;
        if(cause==="withdraw")rmSync(f.paths.desc);
        if(cause==="expire")s.now=f.approval.expiresAt;
        if(cause==="cancel")f.life.abort();
        if(cause==="binding")s.active=false;
        if(cause==="policy")f.cfg.policy.rules=[{id:"deny",effect:"deny",actions:["write_file"],repos:["example/project"],reason:"private"}];
      };
      const r=await f.run();
      expect(fired).toBe(true);
      expect(r).toMatchObject({error:true,outcome:"unknown",phase,delivery:"dispatch-intent"});
      expect(r.reason).toBe(cause==="binding"?"auth":cause==="policy"?"denied":"proof-or-storage");
      expect(s.posts).toHaveLength(["tree","commit","ref"].indexOf(phase));
      const n=s.sent.length;
      const rec=publicationStore(f.roots,()=>s.now,process.getuid!()).open(f.id,true);
      expect(rec.history().at(-1)).toBe(phase+"-intent");
      expect(()=>rec.consume()).toThrow();
      expect(()=>rec.append(phase as "tree"|"commit"|"ref")).toThrow();
      expect(()=>rec.source()).toThrow();
      if(cause==="withdraw"||cause==="expire") {
        expect(await f.restart()("status")).toMatchObject({error:false,outcome:"unknown",last:phase+"-intent"});
        expect((await f.restart()("reconcile")).error).toBe(true);
      }
      expect((await f.restart()()).error).toBe(true);
      expect(s.sent).toHaveLength(n);
    });
  }
  it.each(stages)("validates %s timestamp before either append",stage=>{
    const f=setup(),s=f.state;
    const store=publicationStore(f.roots,()=>s.now,process.getuid!());
    const record=store.open(f.id);
    const prefix=stages.slice(0,stages.indexOf(stage));
    for (const p of prefix) p==="claim"?record.consume():record.append(p);
    for(const now of [epoch-1, f.approval.expiresAt, NaN, epoch+0.5]){
      if(now<epoch&&!prefix.length)continue;
      s.now=now;
      expect(()=>stage==="claim"?record.consume():record.append(stage)).toThrow();
      expect(store.open(f.id,true).history()).toEqual(prefix);
      for(const path of [f.paths.ledger,f.paths.journal])expect(readdirSync(path)).not.toContain(stage);
    }
  });
  it("keeps a withdrawn archive read-only even with unused tickets",async()=>{
    const f=setup();
    rmSync(f.paths.desc);
    expect(await f.run("status")).toMatchObject({outcome:"unused"});
    for(const action of ["publish","reconcile"])expect((await f.restart()(action)).error).toBe(true);
    expect(f.state.sent).toHaveLength(0);
    writeFileSync(join(f.roots.approvals,f.id,"archive.json"),"{}");
    expect((await f.restart()("status")).error).toBe(true);
  });
});

describe("independent inspection and App failure boundaries",()=>{
  it.each(["claim","stop"])("refuses a concurrent %s mixed with unused history",async stage=>{
    const f=setup(),s=f.state;
    const store=publicationStore(f.roots,()=>s.now,process.getuid!());
    const writer=store.open(f.id);
    const reader=store.open(f.id,true);
    let consumed=false;
    const original=JSON.stringify;
    const spy=vi.spyOn(JSON,"stringify").mockImplementation((...args:Parameters<typeof original>)=>{
      const text=original(...args);
      if(!consumed && text==="[]"){
        consumed=true;
        writer.consume();
        if(stage==="stop")writer.stop({phase:"repository",delivery:"before-dispatch",reason:"auth"});
      }
      return text;
    });
    try {expect(()=>reader.snapshot()).toThrow();}finally{spy.mockRestore();}
    expect(consumed).toBe(true);
    const status=await f.restart()("status");
    expect(status).toMatchObject({last:"claim",outcome:"unknown"});
    expect(!!status.stopped).toBe(stage==="stop");
    expect((await f.restart()()).error).toBe(true);
    expect(s.sent).toHaveLength(0);
  });
  it.each(["app-token","app-exchange","app-response","auth","token-error"])("reports sanitized %s before repository dispatch",async stage=>{
    const f=setup(),s=f.state;
    let attempts=0;
    f.auth.token=async()=>{
      attempts++;
      if(stage==="auth")throw new AuthError("private sentinel");
      if(stage==="token-error")throw Error("private sentinel");
      if(stage==="app-token")throw Object.assign(Error("private sentinel"),{name:"TimeoutError"});
      throw new AppExchangeError(stage as "app-exchange"|"app-response",stage==="app-exchange");
    };
    const detail={phase:stage.startsWith("app-")?stage:"app-token",delivery:"before-dispatch",
      reason:stage==="app-response"?"transport":stage==="auth"||stage==="token-error"?"auth":"timeout"};
    expect(await f.run()).toMatchObject({...detail,error:true,outcome:"unknown"});
    expect(await f.restart()("status")).toMatchObject({last:"claim",outcome:"unknown",stopped:detail});
    expect((await f.restart()()).error).toBe(true);
    expect(attempts).toBe(1);
    expect(s.sent).toHaveLength(0);
    expect(JSON.stringify([s.out,f.activity])).not.toContain("private sentinel");
  });
  it("stops a clock retreat below the durable tail before sending",async()=>{
    const f=setup(),s=f.state;
    s.now=epoch+5000;
    s.onScan=stage=>{if(stage==="tree-intent")s.now=epoch};
    expect(await f.run()).toMatchObject({error:true,outcome:"unknown",reason:"proof-or-storage"});
    expect(s.posts).toHaveLength(0);
    expect(await f.restart()("status")).toMatchObject({last:"tree-intent"});
  });
});

describe("protected publisher binding",()=>{
  it("reports missing dependencies locally and never falls back to ready files",async()=>{
    const f=setup();
    const standalone=f.restart(null);
    expect(await standalone("preflight")).toMatchObject({ready:false,blocker:"issuer_unbound",publisher_write:"unknown"});
    for(const action of ["publish","status","reconcile"]) expect(await standalone(action)).toMatchObject({error:true,blocker:"issuer_unbound"});
    for(const missing of ["decision_custody","review_archive","durable_storage","withdrawal_fence"] as const) {
      const bound=f.restart({resolve:()=>({missing})});
      expect(await bound("preflight")).toMatchObject({ready:false,blocker:missing});
      expect(await bound()).toMatchObject({error:true,blocker:missing});
    }
    const fail=f.restart({resolve:()=>{throw Error("private diagnostic");}});
    expect(await fail("preflight")).toMatchObject({ready:false,blocker:"issuer_unavailable"});
    expect(f.state.out.join("")).not.toContain("private diagnostic");
    expect(await f.run("preflight")).toMatchObject({ready:true,scope:"dependencies-only",publisher_write:"unknown"});
    await expect(f.run("preflight",{operation:f.id})).rejects.toThrow();
    await expect(f.run("preflight",{issuer:"other"})).rejects.toThrow();
    expect(f.state.tokens+f.host.begins).toBe(0);
    expect(readdirSync(f.paths.ledger)).toEqual(["ready"]);
  });
  it("binds the native caller and refuses substitution before begin",async()=>{
    const f=setup();
    let seen;
    await f.restart({resolve(caller,op){seen={...caller,op};return {missing:"caller"};}})();
    expect(seen).toEqual({agentId:"caller",workspaceId:"workspace",signal:f.signal.signal,op:f.id});
    f.state.agentId="other";
    expect((await f.run()).error).toBe(true);
    f.state.agentId="caller";
    f.row.binding="0".repeat(64);
    expect((await f.run()).error).toBe(true);
    expect(f.host.begins+f.state.tokens).toBe(0);
  });
  it("requires settlement and durable readback before reporting success after restart",async()=>{
    const f=setup();
    f.host.beforeFinish=()=>{throw Error("private failure");};
    expect(await f.run()).toMatchObject({error:true,outcome:"unknown"});
    expect(f.host.finishes).toBe(1);
    expect(await f.restart()("status")).toMatchObject({last:"verified",outcome:"unknown"});
    expect((await f.restart()()).error).toBe(true);
    expect(f.state.posts).toHaveLength(3);
    expect(f.state.out.join("")).not.toContain("private failure");
  });
  it.each(["withdraw","late","double","substitute","expire"])("holds a %s dispatch without replay",async reason=>{
    const f=setup();
    let exposed: string[]=[];
    f.host.send=async (_url,request)=>{
      exposed=Object.keys(request).sort();
      if(reason==="withdraw")throw Error("withdrawn");
      if(reason==="expire")f.state.now=f.approval.expiresAt;
      if(reason==="late")await Promise.resolve();
      const response=request.dispatch();
      if(reason==="double")request.dispatch();
      return reason==="substitute"?{...await response}:response;
    };
    expect(await f.run()).toMatchObject({error:true,outcome:"unknown"});
    expect(exposed).toEqual(["dispatch","method","redirect"]);
    expect(f.host.finishes).toBe(1);
    expect(f.state.sent).toHaveLength(["double","substitute"].includes(reason)?1:0);
    expect((await f.restart()()).error).toBe(true);
    expect(f.host.begins).toBe(1);
    expect(f.state.posts).toHaveLength(0);
  });
  it("holds the claim across a restart even if both native journals still look unused",async()=>{
    const f=setup();
    f.row.spent=1;
    f.row.outcome="unknown";
    expect(await f.restart()("status")).toMatchObject({outcome:"unknown"});
    expect((await f.restart()()).error).toBe(true);
    expect(f.host.begins+f.state.tokens).toBe(0);
  });
});
