import {Reflector} from '@nestjs/core';
import {UnifiedAccessGuard} from '../../server/common/access/unified-access.guard';
import {ProfessionalScoped} from '../../server/common/access/unified-access.decorators';
import type {AccessPrincipal} from '../../shared/access-control.interface';
import type {BusinessAction,BusinessModule,PersonalPermissionRule} from '../../shared/business-permissions';
import {canManageProfessionalRecord} from '../../shared/professional-access';
import {createBusinessPermissionEvaluator,hasBusinessPermissionSomewhere} from '../../shared/business-permissions';
import {CROSS_INSPECTION_PAGE} from '../../shared/page-access';
import {PERMISSION_ROUTE_CLASSIFICATIONS} from '../../shared/permission-route-classification';
import {SITE_MEMBER_BACKUP_ACCOUNT_ID} from '../../shared/site-member-backup';
import {FilePublicationController} from '../../server/modules/file-publication/file-publication.controller';
import {FilePublicationRecordsController} from '../../server/modules/file-publication/file-publication-records.controller';

class Endpoint {handle(){}}
ProfessionalScoped()(Endpoint.prototype,'handle',Object.getOwnPropertyDescriptor(Endpoint.prototype,'handle')!);
const rule=(module:BusinessModule,actions:BusinessAction[],building:'A楼'|'B楼'|null=null):PersonalPermissionRule=>({id:`${module}-${actions.join('-')}-${building?.slice(0,1)||'all'}`,module,actions,effect:'allow',buildings:building?[building]:null,specialties:null});
const actor=(rules:PersonalPermissionRule[]):AccessPrincipal=>({role:'guest',purchaseBuilding:null,accountId:'local-synthetic-person',authorizationVersion:1,effectiveAuthorization:{mode:'independent',baseline:{nativeRole:null,pages:[],rules},overrides:{rules:[],allowPages:[],denyPages:[]}}});
function checkedRequest(principal:AccessPrincipal|undefined,path:string,method='GET',legacyPages:readonly string[]|null=[]){
  const guard=new UnifiedAccessGuard(new Reflector(),{
    cookieName:'synthetic',isAccessControlEnabled:()=>true,
    renew:()=>principal ? {principal,principalFingerprint:'synthetic'} : undefined,
    ...(legacyPages ? {pagePermissions:()=>({paths:legacyPages,configured:true})} : {}),
  } as never);
  const req:{method:string;originalUrl:string;url:string;query:object;headers:object;accessPrincipal?:AccessPrincipal}={method,originalUrl:path,url:path,query:{},headers:{}};
  const allowed=guard.canActivate({getClass:()=>Endpoint,getHandler:()=>Endpoint.prototype.handle,switchToHttp:()=>({getRequest:()=>req,getResponse:()=>({once:jest.fn()})})} as never);
  return {allowed,principal:req.accessPrincipal!};
}
function request(principal:AccessPrincipal,path:string,method='GET'){return checkedRequest(principal,path,method).allowed;}
describe('configured business guard direct API checks',()=>{
  it('blocks unknown APIs and fixed administrator APIs even with business grants',()=>{
    const principal=actor([rule('purchase',['read','create','delete','approve'])]);
    expect(request(principal,'/api/access/configuration/accounts','POST')).toBe(false);
    expect(request(principal,'/api/purchase-inventory/new-write','POST')).toBe(false);
    expect(request(principal,'/api/bitable/table-fields')).toBe(false);
  });
  it('create-only can load its application selector without list read',()=>{
    const principal=actor([rule('purchase',['create'])]);
    expect(request(principal,'/api/purchase-inventory/application-options')).toBe(true);
    expect(request(principal,'/api/purchase-inventory/dashboard')).toBe(false);
    expect(request(principal,'/api/purchase-inventory/records/recSynthetic','PATCH')).toBe(false);
  });
  it('admits shared publication choices for explicit create while keeping history and admin writes separate',()=>{
    const principal=actor([rule('file_publication',['create'])]);
    expect(request(principal,'/api/file-publication/options')).toBe(true);
    expect(request(principal,'/api/file-publication/recipient-people?q=fixture')).toBe(true);
    expect(request(actor([rule('file_publication',['read'])]),'/api/file-publication/recipient-people?q=fixture')).toBe(false);
    expect(request(actor([rule('file_publication_table',['read'])]),'/api/file-publication/recipient-people?q=fixture')).toBe(false);
    expect(request(principal,'/api/file-publication/parse','POST')).toBe(true);
    expect(request(principal,'/api/file-publication/batches')).toBe(false);
    expect(request(principal,'/api/file-publication/presets','POST')).toBe(false);
    expect(request(actor([rule('file_publication_table',['read'])]),'/api/file-publication/options')).toBe(true);
  });
  it('honors a legacy record-only personal grant at the actual file publication options and query handlers',()=>{
    const legacy:AccessPrincipal={role:'building_admin',purchaseBuilding:'A楼',accountId:'local-legacy-building',
      personalRules:[rule('file_publication_table',['read'])]};
    const guard=new UnifiedAccessGuard(new Reflector(),{
      cookieName:'synthetic',isAccessControlEnabled:()=>true,
      renew:()=>({principal:legacy,principalFingerprint:'synthetic'}),
    } as never);
    const check=(method:string,path:string,handler:Function,controller:Function)=>{
      const req={method,originalUrl:path,url:path,query:{},headers:{}};
      return guard.canActivate({getClass:()=>controller,getHandler:()=>handler,switchToHttp:()=>({getRequest:()=>req,getResponse:()=>({once:jest.fn()})})} as never);
    };
    expect(check('GET','/api/file-publication/options',FilePublicationController.prototype.getOptions,FilePublicationController)).toBe(true);
    expect(check('POST','/api/file-publication/records/query',FilePublicationRecordsController.prototype.query,FilePublicationRecordsController)).toBe(true);
    expect(check('POST','/api/file-publication/presets',FilePublicationController.prototype.changePresets,FilePublicationController)).toBe(false);
  });
  it('confirm-only inventory can use shared choices without receiving create',()=>{
    const principal=actor([rule('inventory',['confirm'])]);
    expect(request(principal,'/api/inventory-management/movement-options')).toBe(true);
    expect(request(principal,'/api/inventory-management/movements','POST')).toBe(false);
  });
  it('upsert entry accepts one candidate but never an unrelated read grant',()=>{
    expect(request(actor([rule('schedule_assignments',['create'])]),'/api/duty-schedules/emergency-duty','POST')).toBe(true);
    expect(request(actor([rule('schedule_assignments',['read'])]),'/api/duty-schedules/emergency-duty','POST')).toBe(false);
  });
  it('basic application personnel dependency never opens private profiles',()=>{
    const principal=actor([rule('leave_requests',['create'])]);
    expect(request(principal,'/api/bitable/person-profiles')).toBe(true);
    expect(request(principal,'/api/bitable/person-profiles?forceRefresh=true')).toBe(false);
    expect(request(principal,'/api/bitable/person-profile-details')).toBe(false);
  });
  it('read and refresh require a common record scope, not independent somewhere grants',()=>{
    const principal=actor([rule('equipment_ledger',['read'],'A楼'),rule('equipment_ledger',['refresh'],'B楼')]);
    const checked=checkedRequest(principal,'/api/equipment-ledger/dashboard?refresh=true');
    expect(checked.allowed).toBe(true);
    expect(canManageProfessionalRecord(checked.principal,'电气','A楼')).toBe(false);
    expect(canManageProfessionalRecord(checked.principal,'电气','B楼')).toBe(false);
    expect(principal.permissionContext).toBeUndefined();
    expect(principal.permissionRequirements).toBeUndefined();
  });
  it('a personal deny still prevents the request even when the template grants it',()=>{
    const principal=actor([rule('certification',['notify'])]);
    principal.effectiveAuthorization!.overrides.rules=[{...rule('certification',['notify']),id:'deny-notify',effect:'deny'}];
    expect(request(principal,'/api/bitable/campus-certificate-dashboard/notify-expiring','POST')).toBe(false);
  });
  it('compiled previews freeze one policy snapshot and do not cache later authorizations',()=>{
    const principal=actor([rule('knowledge',['read'])]),before=createBusinessPermissionEvaluator(principal);
    principal.effectiveAuthorization!.baseline.rules=[];
    expect(before({module:'knowledge',action:'read'}).allowed).toBe(true);
    expect(createBusinessPermissionEvaluator(principal)({module:'knowledge',action:'read'}).allowed).toBe(false);
  });
  it('accepts the real UI context shape without cloning login callbacks',()=>{
    const principal={...actor([rule('knowledge',['read'])]),login:async()=>true,logout:async()=>true,requestLogin:()=>{}};
    expect(createBusinessPermissionEvaluator(principal)({module:'knowledge',action:'read'}).allowed).toBe(true);
  });
  it('V1 professional principals cannot use forced refresh to evade a read deny',()=>{
    const principal:AccessPrincipal={role:'professional_engineer',purchaseBuilding:'A楼',buildings:['A楼'],specialties:['电气'],personalRules:[{...rule('inventory',['read']),effect:'deny'}]};
    expect(request(principal,'/api/inventory-management/dashboard?refresh=1')).toBe(false);
  });
  it('purchase active polling remains read, but an additional explicit force flag still needs refresh',()=>{
    const principal=actor([rule('purchase',['read'])]);
    expect(request(principal,'/api/purchase-inventory/dashboard?refresh=active')).toBe(true);
    expect(request(principal,'/api/purchase-inventory/dashboard?refresh=active&forceRefresh=true')).toBe(false);
  });
});

describe('cross-inspection management admission for individual site members',()=>{
  const page='/risk-inspection-dashboard';
  const accountId=`feishu-${'a'.repeat(64)}`;
  const member=(rules:PersonalPermissionRule[]=[]):AccessPrincipal=>{
    const principal=actor(rules);
    principal.effectiveAuthorization!.baseline.nativeRole='site_member';
    principal.effectiveAuthorization!.baseline.pages=[CROSS_INSPECTION_PAGE];
    return {...principal,role:'site_member',accountId};
  };
  const entries=[
    ['GET','/api/risk-inspection/cross/issues/drill/editor'],
    ['GET','/api/risk-inspection/cross/issues/other/recSynthetic/editor?targetKind=change'],
    ['POST','/api/risk-inspection/cross/issues/change'],
    ['PATCH','/api/risk-inspection/cross/issues/drill/recSynthetic'],
  ] as const;
  const views=[
    ['GET','/api/risk-inspection/cross'],
    ['GET','/api/risk-inspection/cross/guides'],
  ] as const;
  const routes=[...entries,...views] as const;

  it('marks only the six guarded operations and preserves their risk classification',()=>{
    const marked=PERMISSION_ROUTE_CLASSIFICATIONS.filter(route=>route.protection==='cross-issue-member-building-scope');
    expect(marked.map(({method,path,permission})=>[method,path,permission])).toEqual([
      ['GET','/api/risk-inspection/cross',{module:'risk',action:'read'}],
      ['GET','/api/risk-inspection/cross/issues/:kind/editor',{module:'risk',action:'update'}],
      ['GET','/api/risk-inspection/cross/issues/:kind/:recordId/editor',{module:'risk',action:'update'}],
      ['POST','/api/risk-inspection/cross/issues/:kind',{module:'risk',action:'update'}],
      ['PATCH','/api/risk-inspection/cross/issues/:kind/:recordId',{module:'risk',action:'update'}],
      ['GET','/api/risk-inspection/cross/guides',{module:'risk',action:'read'}],
    ]);
  });

  it('admits all four with current page read and confers no global update permission',()=>{
    const principal=member();
    principal.effectiveAuthorization!.baseline.pages.push(page);
    for(const [method,path] of entries){
      const checked=checkedRequest(principal,path,method);
      expect(checked.allowed).toBe(true);
      expect(checked.principal.permissionContext).toEqual({module:'risk',action:'update'});
      expect(hasBusinessPermissionSomewhere(checked.principal,{module:'risk',action:'update'})).toBe(false);
    }
    expect(request(principal,'/api/risk-inspection/cross/issues/other/recSynthetic','DELETE')).toBe(false);
    expect(request(principal,'/api/risk-inspection/ali-monthly-quality/issues/recSynthetic/supplemental','PATCH')).toBe(false);
  });

  it('rejects explicit page denies even when an update grant or full risk read would allow',()=>{
    const principal=member([rule('risk',['update'])]);
    principal.effectiveAuthorization!.overrides.denyPages=[CROSS_INSPECTION_PAGE];
    for(const [method,path] of routes) expect(checkedRequest(principal,path,method,[CROSS_INSPECTION_PAGE]).allowed).toBe(false);
    principal.effectiveAuthorization!.baseline.pages.push(page);
    for(const [method,path] of routes) expect(checkedRequest(principal,path,method,[page]).allowed).toBe(false);
    principal.effectiveAuthorization!.overrides.denyPages=[page];
    for(const [method,path] of views) expect(request(principal,path,method)).toBe(true);
    for(const [method,path] of entries) expect(request(principal,path,method)).toBe(false);
    expect(request(principal,'/api/risk-inspection/ali')).toBe(false);
  });

  it('honors removal from the followed role and personal restoration without granting the general risk APIs',()=>{
    const principal=member();
    principal.effectiveAuthorization!.baseline.pages=['/monthly-schedule'];
    for(const [method,path] of routes){
      expect(checkedRequest(principal,path,method,[CROSS_INSPECTION_PAGE]).allowed).toBe(false);
      expect(checkedRequest(principal,path,method,null).allowed).toBe(false);
      expect(checkedRequest(member(),path,method,[]).allowed).toBe(true);
    }
    principal.effectiveAuthorization!.overrides.allowPages=[CROSS_INSPECTION_PAGE];
    for(const [method,path] of routes) expect(request(principal,path,method)).toBe(true);
    expect(checkedRequest(principal,'/api/risk-inspection/ali','GET',[CROSS_INSPECTION_PAGE]).allowed).toBe(false);
    expect(hasBusinessPermissionSomewhere(principal,{module:'risk',action:'read'})).toBe(false);
    expect(hasBusinessPermissionSomewhere(principal,{module:'risk',action:'update'})).toBe(false);
  });

  it.each(['baseline','overrides'] as const)('uses the dedicated page with a generic risk read deny in %s',source=>{
    const principal=member([rule('risk',['read'])]);
    principal.effectiveAuthorization!.baseline.pages.push('/monthly-schedule');
    principal.effectiveAuthorization![source].rules=[{...rule('risk',['read']),effect:'deny'}];
    for(const [method,path] of routes) expect(request(principal,path,method)).toBe(true);
    expect(request(principal,'/api/risk-inspection/ali')).toBe(false);
    expect(hasBusinessPermissionSomewhere(principal,{module:'risk',action:'read'})).toBe(false);
    expect(hasBusinessPermissionSomewhere(principal,{module:'risk',action:'update'})).toBe(false);

    principal.effectiveAuthorization!.overrides.rules.push({...rule('risk',['update']),effect:'deny'});
    for(const [method,path] of entries) expect(request(principal,path,method)).toBe(false);
    for(const [method,path] of views) expect(request(principal,path,method)).toBe(true);
  });

  it('does not admit the shared backup, an invalid identity, an expired session or a read-only guest',()=>{
    const principal=member([rule('risk',['read','update'])]);
    for(const [method,path] of routes){
      expect(request({...principal,accountId:SITE_MEMBER_BACKUP_ACCOUNT_ID},path,method)).toBe(false);
      expect(request({...principal,accountId:'unverified-site-member'},path,method)).toBe(false);
      expect(checkedRequest(undefined,path,method).allowed).toBe(false);
    }
    const guest=actor([rule('risk',['read'])]);
    for(const [method,path] of entries) expect(request(guest,path,method)).toBe(false);
    for(const [method,path] of views) expect(request(guest,path,method)).toBe(true);
  });

  it('projects the dedicated page for legacy individual members and never grants general risk or refresh',()=>{
    const principal={...member(),accountId:`local-external-${'b'.repeat(64)}`,effectiveAuthorization:undefined};
    for(const [method,path] of routes){
      expect(checkedRequest(principal,path,method,[page]).allowed).toBe(true);
      expect(checkedRequest(principal,path,method,[CROSS_INSPECTION_PAGE]).allowed).toBe(true);
      expect(checkedRequest(principal,path,method,['/monthly-schedule']).allowed).toBe(true);
      expect(checkedRequest(principal,path,method,null).allowed).toBe(true);
    }
    expect(checkedRequest(principal,'/api/risk-inspection/ali','GET',[CROSS_INSPECTION_PAGE]).allowed).toBe(false);
    expect(checkedRequest(principal,`${entries[0][1]}?forceRefresh=1`,'GET',[page]).allowed).toBe(false);
    const deniedRisk={...principal,personalRules:[{...rule('risk',['read']),effect:'deny' as const}]};
    for(const [method,path] of routes) expect(request(deniedRisk,path,method)).toBe(true);
    expect(checkedRequest(deniedRisk,'/api/risk-inspection/ali','GET',[page]).allowed).toBe(false);
  });
});
