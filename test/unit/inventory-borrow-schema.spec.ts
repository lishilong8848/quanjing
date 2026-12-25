import { configureBorrow } from '../../scripts/configure-inventory-borrow';
import { BORROW_FIELDS, borrowStockFormula, originalStockFormula, skuWarehouseStockFormula } from '../../shared/inventory-borrow-schema';
import { BORROW_RETURN_FIELDS } from '../../shared/inventory-borrow-return';

function fixture() {
  const field = (name: string, id: string, type: number, expression?: string) => ({
    field_name: name, field_id: id, type,
    property: { formula_expression: expression, formatter: '0.0' },
  });
  const ids = { ledgerTable:'tblLedger',borrowTable:'tblBorrow',inboundTotal:'fldIn',outboundTotal:'fldOut',initial:'fldInit',quantity:'fldQty' };
  const balance = field('剩余库存','fldBalance',20,originalStockFormula(ids));
  const markers = [field('入库创建标识','fldCreate',1),field('入库请求指纹','fldFingerprint',1)];
  const identity = [field('楼栋','fldBuilding',3), field('物品类别号','fldSku',1)];
  const tables: Record<string, ReturnType<typeof field>[]> = {
    tblLedger: [...markers,...identity,balance,field('当前累积入库数量','fldIn',19),field('当前累积出库数量','fldOut',19),field('初始化库存数量','fldInit',2)],
    tblBorrow: [field('借调数量','fldQty',2),field('借出楼栋','fldSource',3),field('物品类别号','fldLink',18),
      field('借调时间','fldTime',5),field('预期归还时间','fldDue',5),field('物品申请人','fldPerson',11),field('经办人','fldOperator',11),
      field('借调原因','fldReason',1),field('物品状态','fldStatus',3)],
    tblCatalog: [...markers,...identity],
  };
  const api = {
    list: async (id: string) => tables[id],
    create: jest.fn(async (id: string, name: string, type:number) => { tables[id].push(field(name,'fldNew'+tables[id].length,type)); }),
    formula: jest.fn(async (_id: string, fieldId: string, update: Parameters<Parameters<typeof configureBorrow>[0]['formula']>[2]) => {
      expect(fieldId).toBe(balance.field_id);
      Object.assign(balance, JSON.parse(JSON.stringify(update)));
    }),
    hasBorrowPostings: jest.fn(async () => false),
  };
  return { run: (apply: Parameters<typeof configureBorrow>[4]) => configureBorrow(api, 'tblLedger','tblBorrow','tblCatalog',apply), balance, ids, tables, api };
}
describe('库存借调字段配置', () => {
  it('按物品和楼栋累计借出时，原公式保留手工借出，只给匹配的借入和已确认归还加账', async () => {
    const { run, tables, ids, balance, api } = fixture();
    await run('fields-only');
    const lookup = 'bitable::$table[tblBorrow].FILTER(CurrentValue.$column[fldNativeSku]=bitable::$table[tblLedger].$field[fldSku]&&' +
      'CurrentValue.$column[fldSource]=bitable::$table[tblLedger].$field[fldBuilding]).$column[fldQty].LISTCOMBINE().SUM()';
    tables.tblLedger.push({ field_name: '当前累积借调数量', field_id: 'fldBorrow', type: 19, property: { formula_expression: lookup, formatter: '0' } });
    tables.tblBorrow.find(field => field.field_name === '物品类别号')!.type = 1;
    tables.tblBorrow.push({ field_name: '物品类别号（程序）', field_id: 'fldNativeSku', type: 1, property: { formula_expression: undefined, formatter: '' } });
    const original = skuWarehouseStockFormula({ ...ids, borrowTotal: 'fldBorrow' });
    balance.property.formula_expression = original;
    const { snapshot } = await run('formula-snapshot');
    expect(snapshot?.candidate.startsWith(original + '+IF(ISBLANK(')).toBe(true);
    expect(snapshot?.candidate).toContain('CurrentValue.$column[fldNativeSku]=bitable::$table[tblLedger].$field[fldSku]');
    expect(snapshot?.candidate).toContain('双方已确认归还');
    expect(snapshot?.candidate).toContain('已归还');
    expect(api.formula).not.toHaveBeenCalled();
    await run('formula-only');
    expect(balance.property.formula_expression).toEqual(snapshot?.candidate);
    await run('formula-only');
    expect(api.formula).toHaveBeenCalledTimes(1);
    tables.tblLedger.at(-1)!.property.formula_expression = lookup.replace('fldQty', 'fldOther');
    await expect(run('formula-only')).rejects.toThrow('查找引用');
    expect(api.formula).toHaveBeenCalledTimes(1);
  });
  it('仅补字段时按原表分配借调和归还字段，第二次执行不重复创建或更新库存公式', async () => {
    const {run,api,balance,tables} = fixture();
    const original = JSON.stringify(balance);
    expect(await run('fields-only')).toMatchObject({ready:false, fieldsReady:true, addedFields:[...Object.values(BORROW_FIELDS), ...Object.values(BORROW_RETURN_FIELDS)], formulaUpdatePlanned:true});
    expect(api.create.mock.calls.map(([table])=>table)).toEqual(['tblLedger', ...Array(10).fill('tblBorrow')]);
    expect(api.create.mock.calls.slice(-4).map(([,name,type])=>[name,type])).toEqual([
      ['借调归还办理凭证',1],['实际归还时间',5],['借出方确认时间',5],['归还办理状态',1],
    ]);
    expect(await run('fields-only')).toMatchObject({addedFields:[], fieldsReady:true});
    expect(api.create).toHaveBeenCalledTimes(11);
    expect(api.formula).not.toHaveBeenCalled();
    expect(JSON.stringify(balance)).toBe(original);
    tables.tblBorrow.find(f=>f.field_name===BORROW_FIELDS.requiresReturn)!.field_id = '';
    await expect(run('fields-only')).rejects.toThrow(BORROW_FIELDS.requiresReturn);
    expect(api.create).toHaveBeenCalledTimes(11);
  });
  it('只读列出所有缺少的字段；中途失败后只补剩余字段，最后更新并回读一次原公式', async () => {
    const {run,balance,ids,tables,api}=fixture();
    expect((await run(false)).addedFieldsPlanned).toHaveLength(11);
    expect(api.create).not.toHaveBeenCalled();
    api.create.mockImplementationOnce(async(id,name)=>{tables[id].push({field_name:name,field_id:'fldKey',type:1,property:{formula_expression:undefined,formatter:''}});})
      .mockRejectedValueOnce(new Error('offline'));
    await expect(run(true)).rejects.toThrow('offline');
    expect(api.formula).not.toHaveBeenCalled();
    await expect(run(true)).resolves.toMatchObject({ready:true});
    const sourceId = tables.tblBorrow.find(f=>f.field_name===BORROW_FIELDS.sourceId)!.field_id;
    const destinationId = tables.tblBorrow.find(f=>f.field_name===BORROW_FIELDS.destinationId)!.field_id;
    expect(balance.property.formula_expression).toBe(borrowStockFormula({...ids,ledgerKey:'fldKey',sourceId,destinationId}));
    expect(balance.property.formula_expression).toContain(originalStockFormula(ids)+'+IF(ISBLANK(');
    await expect(run(true)).resolves.toEqual({ready:true,addedFieldsPlanned:[],formulaUpdatePlanned:false});
    expect(api.formula).toHaveBeenCalledTimes(1);
  });
  it('已启用借调公式的旧版本可单独增加归还字段，原公式不重写', async () => {
    const {run,api,tables} = fixture();
    await run(true);
    tables.tblBorrow=tables.tblBorrow.filter(f=>!Object.values(BORROW_RETURN_FIELDS).some(name=>name===f.field_name));
    expect(await run(false)).toMatchObject({ready:false, addedFieldsPlanned:Object.values(BORROW_RETURN_FIELDS),formulaUpdatePlanned:false});
    expect(await run('fields-only')).toMatchObject({ready:true,addedFields:Object.values(BORROW_RETURN_FIELDS)});
    expect(api.formula).toHaveBeenCalledTimes(1);
  });
  it('保留原字段说明和数值格式，字段设置丢失时不能报告配置成功', async () => {
    const {balance,api,run} = fixture();
    const settings = { formatter:'', type:{ data_type:2, ui_type:'Number', ui_property:{formatter:'0.000'} } };
    Object.assign(balance.property, settings);
    Object.assign(balance, {description:{text:'库内实物数'},is_hidden:false,ui_type:'Formula'});
    await run(true);
    expect(api.formula.mock.calls[0][2]).toMatchObject({property:settings, description:{text:'库内实物数'}, is_hidden:false});

    const lost = fixture();
    lost.api.formula.mockImplementationOnce(async (_id,_fieldId,update) => {
      lost.balance.property.formula_expression = update.property?.formula_expression;
      lost.balance.property.formatter = '0';
    });
    await expect(lost.run(true)).rejects.toThrow('字段设置回读不一致');
  });
  it('适配线上原公式的说明、精度和返回格式，保留回退凭证且拒绝回退已入账借调', async () => {
    const {balance,api,run}=fixture();
    const original = balance.property.formula_expression;
    const description='入库-出库+初始化';
    const settings = {formatter:'0',type:{data_type:2,ui_type:'Number',ui_property:{formatter:'0'}}};
    Object.assign(balance,{description,ui_type:'Formula',is_primary:false});
    Object.assign(balance.property,settings);
    await expect(run('formula-only')).rejects.toThrow('借调字段尚未齐全');
    expect(api.create).not.toHaveBeenCalled();
    await run('fields-only');
    const {snapshot} = await run('formula-snapshot');
    expect(snapshot?.previous).toMatchObject({property:{...settings,formula_expression:original},description:{text:description}});
    expect(api.formula).not.toHaveBeenCalled();
    api.formula.mockImplementation(async (_id,_fieldId,update)=>{
      Object.assign(balance,JSON.parse(JSON.stringify({...update,description:update.description?.text})));
    });
    await run('formula-only');
    expect(api.formula.mock.calls[0][2]).toMatchObject({property:settings,description:{text:description}});
    api.hasBorrowPostings.mockResolvedValueOnce(true);
    await expect(run({restore:snapshot!})).rejects.toThrow('无已入账借调');
    expect(api.formula).toHaveBeenCalledTimes(1);
    await expect(run({restore:snapshot!})).resolves.toMatchObject({restored:true,verified:true});
    expect(balance.property).toMatchObject({...settings,formula_expression:original});
    await expect(run({restore:snapshot!})).resolves.toMatchObject({restored:false,verified:true});
    expect(api.formula).toHaveBeenCalledTimes(2);
  });
  it('登记前识别人员字段类型错误和借调物品关联到其他表，零写入', async () => {
    for (const kind of ['wrong-person-type','wrong-catalog']) {
      const {tables,run,api} = fixture();
      if (kind === 'wrong-person-type') tables.tblBorrow.find(f=>f.field_name==='经办人')!.type = 1;
      else Object.assign(tables.tblBorrow.find(f=>f.field_name==='物品类别号')!.property,{table_id:'tblElsewhere'});
      await expect(run(true)).rejects.toThrow(kind === 'wrong-person-type' ? '经办人' : '关联');
      expect(api.create).not.toHaveBeenCalled();
      expect(api.formula).not.toHaveBeenCalled();
    }
  });
  it('原库存公式变化或已有字段同名异型时，在任何写入之前停止', async () => {
    const first=fixture();
    first.balance.property.formula_expression+='-1';
    await expect(first.run(true)).rejects.toThrow('原有计算规则');
    expect(first.api.create).not.toHaveBeenCalled();
    const second=fixture();
    second.tables.tblBorrow.push({...second.balance,field_name:BORROW_FIELDS.sourceId});
    await expect(second.run(true)).rejects.toThrow(BORROW_FIELDS.sourceId);
    expect(second.api.create).not.toHaveBeenCalled();
  });
});
