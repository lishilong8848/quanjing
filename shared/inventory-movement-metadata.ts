export const INVENTORY_MOVEMENT_NATIVE_SKU_FIELD = '物品类别号（程序）';

export const INVENTORY_SPECIFICATION_FIELD_NAMES = ['规格型号', '规格型号、设备序列号'] as const;
export const INVENTORY_LEGACY_SPECIFICATION_FIELD = INVENTORY_SPECIFICATION_FIELD_NAMES[1];
export const INVENTORY_SPECIALTY_FIELD_NAMES = ['所属设备', '所属专业/设备/所持人'] as const;
export const INVENTORY_LEGACY_SPECIALTY_FIELD = INVENTORY_SPECIALTY_FIELD_NAMES[1];

export const INVENTORY_INBOUND_RESPONSIBLE_FIELDS = ['责任人', '入库责任人', '经办人'] as const;
export const INVENTORY_RESPONSIBLE_OVERRIDE_FIELD = '程序责任人';

export const INVENTORY_MOVEMENT_ITEM_FIELDS = [
  '一级分类',
  '二级分类',
  '名称',
  '规格型号、设备序列号',
  '品牌',
  '计数单位',
  INVENTORY_LEGACY_SPECIALTY_FIELD,
  '库内外',
] as const;
