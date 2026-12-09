import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Link2, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT } from '@shared/equipment-history.interface';
import type { EquipmentRepairAssetCandidate, EquipmentRepairAssetCandidatePage, EquipmentRepairHistory, EquipmentUnboundRepair, EquipmentUnboundRepairPage } from '@shared/equipment-history.interface';
import { bindRepairAsset, getRepairAssetCandidates, getUnboundRepairs } from './api';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });

function faultTime(iso: string | null) {
  return iso && Number.isFinite(Date.parse(iso)) ? `故障时间 ${dateFormat.format(new Date(iso))}` : '';
}

function assetIdentifiers(asset: EquipmentRepairAssetCandidate) {
  return [asset.location ? `位置 ${asset.location}` : '', asset.serial ? `序列号 ${asset.serial}` : ''].filter(Boolean).join(' · ');
}

function requestFailure(error: unknown, fallback: string) {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } })?.response;
  const status = response?.status;
  const message = response?.data?.message;
  return {
    uncertain: !status || status >= 500 || status === 408,
    text: status === 401 ? '登录已失效，请重新登录' : status === 403 ? '当前账号无权关联这条维修记录' :
      (status && [400, 404, 409, 503].includes(status) && typeof message === 'string' && message.length <= 120) ? message : fallback,
  };
}

export function RepairAssetBindingDialog({ assetId, open, onOpenChange, onBound }: {
  assetId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBound: (repair: EquipmentRepairHistory, assetIds: readonly string[]) => void;
}) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState({ search: '', page: 1 });
  const [listing, setListing] = useState<EquipmentUnboundRepairPage | EquipmentRepairAssetCandidatePage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selection, setSelection] = useState<EquipmentUnboundRepair | null>(null);
  const [selectedDevices, setSelectedDevices] = useState<EquipmentRepairAssetCandidate[]>([]);
  const [deviceRepair, setDeviceRepair] = useState<EquipmentUnboundRepair | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [needsCheck, setNeedsCheck] = useState(false);
  const [bound, setBound] = useState<EquipmentUnboundRepair | null>(null);
  const confirmedIds = useRef(new Set<string>());
  const repairQuery = useRef({ search: '', page: 1 });
  const searchInput = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const lifetime = useRef<AbortSignal | null>(null);
  const choosingDevice = deviceRepair !== null;
  const kindName = choosingDevice ? '设备' : '维修单';
  const matching = listing?.items.filter((item) => choosingDevice || !confirmedIds.current.has(item.id));
  const selectedBuilding = selectedDevices[0]?.building;
  const atLimit = selectedDevices.length >= EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => controller.abort();
  }, [assetId, open]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const load = deviceRepair
      ? getRepairAssetCandidates({ repairId: deviceRepair.id, ...query }, controller.signal)
      : getUnboundRepairs({ ...(assetId ? { assetId } : {}), ...query }, controller.signal);
    void load.then((result) => {
      if (!controller.signal.aborted) setListing(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(requestFailure(error, `${kindName}暂时无法读取，请重试`).text);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [assetId, deviceRepair, kindName, open, query]);

  const readPage = (search: string, page: number) => {
    setListing(null);
    setSelection(null);
    setLoading(true);
    setLoadError('');
    setSaveError('');
    setQuery({ search, page });
  };

  const save = async () => {
    const signal = lifetime.current;
    const repair = deviceRepair || selection;
    const targetIds = assetId ? [assetId] : selectedDevices.map((device) => device.id);
    if (!repair || !targetIds.length || !signal || signal.aborted || inFlight.current || bound || loading) return;
    inFlight.current = true;
    setSaving(true);
    setSaveError('');
    try {
      const result = await bindRepairAsset(assetId ? { assetId, repairId: repair.id } : { assetIds: targetIds, repairId: repair.id });
      if (signal.aborted) return;
      confirmedIds.current.add(repair.id);
      setBound(repair);
      onBound(result.repair, result.assetIds ?? targetIds);
    } catch (error: unknown) {
      if (signal.aborted) return;
      const failure = requestFailure(error, '关联暂未确认，请用所选维修单重新核对');
      setNeedsCheck(needsCheck || failure.uncertain);
      setSaveError(failure.text);
    } finally {
      inFlight.current = false;
      if (!signal.aborted) setSaving(false);
    }
  };

  const goToDevices = () => {
    if (!selection || loading) return;
    repairQuery.current = { search: query.search, page: listing?.page ?? query.page };
    setDeviceRepair(selection);
    setSelectedDevices([]);
    setInput('');
    readPage('', 1);
    searchInput.current?.focus();
  };
  const returnToRepairs = () => {
    setDeviceRepair(null);
    setSelectedDevices([]);
    setBound(null);
    setNeedsCheck(false);
    const { search, page } = repairQuery.current;
    setInput(search);
    readPage(search, page);
    requestAnimationFrame(() => searchInput.current?.focus());
  };

  const locked = saving || needsCheck;
  const toggleDevice = (device: EquipmentRepairAssetCandidate) => {
    if (locked) return;
    setSelectedDevices((previous) => {
      if (previous.some((item) => item.id === device.id)) return previous.filter((item) => item.id !== device.id);
      if (previous.length >= EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT || (previous.length && previous[0].building !== device.building)) return previous;
      return [...previous, device];
    });
    setSaveError('');
  };
  const close = () => { if (!inFlight.current) onOpenChange(false); };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent showCloseButton={false} className={`equipment-ledger-dialog ${assetId ? 'sm:max-w-2xl' : 'equipment-repair-binding-dialog'}`}
        data-browsing={assetId || bound ? undefined : true}
        onCloseAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{assetId ? '关联已有维修单' : '未关联维修单'}</DialogTitle>
          <DialogDescription>{assetId ? '从维修项目汇总表选择一条维修单，关联到当前设备。'
            : bound ? '关联结果' : choosingDevice ? '第 2 步 · 勾选同一楼栋的设备' : '第 1 步 · 选择维修单'}</DialogDescription>
        </DialogHeader>
        {deviceRepair && !bound ? (
          <section className="equipment-inspection-preview equipment-repair-binding-context" aria-label="所选维修单">
            <h3>已选维修单 · {deviceRepair.repairNumber || '单号未填写'}</h3>
            {deviceRepair.deviceName || deviceRepair.deviceCode ? (
              <p>{[deviceRepair.deviceName ? `原设备 ${deviceRepair.deviceName}` : '',
                deviceRepair.deviceCode ? `原设备编号 ${deviceRepair.deviceCode}` : ''].filter(Boolean).join(' · ')}</p>
            ) : null}
            <p>{[deviceRepair.building, deviceRepair.status, deviceRepair.needsClosure ? '待结案' : '', faultTime(deviceRepair.faultAt)].filter(Boolean).join(' · ')}</p>
            {deviceRepair.fault ? <p><strong>故障描述</strong> {deviceRepair.fault}</p> : null}
          </section>
        ) : null}
        <div className={`equipment-ledger-detail-body equipment-inspection-body${choosingDevice && !bound ? ' equipment-repair-binding-picker' : ''}`} aria-busy={loading || saving}>
          {bound ? (
            <div className="equipment-inspection-success" role="status">
              <strong>已核对关联结果</strong>
              <p>{bound.repairNumber || '所选维修单'}已加入{assetId ? '当前设备' : `${selectedDevices.length} 台设备的`}机历，台账关联状态为「已关联」。</p>
            </div>
          ) : (
            <>
              <div className="equipment-repair-binding-candidates">
                <form className="equipment-inspection-search" role="search" onSubmit={(event) => {
                  event.preventDefault();
                  if (!locked) readPage(input.trim(), 1);
                }}>
                  <Input ref={searchInput} value={input} onChange={(event) => setInput(event.target.value)} maxLength={160}
                    placeholder={choosingDevice ? '设备名称、编号、位置或序列号' : '维修单号、设备名称或编号'}
                    aria-label={choosingDevice ? '搜索可关联设备' : '搜索未绑定维修单'} disabled={locked} />
                  <Button type="submit" variant="outline" disabled={locked}><Search aria-hidden="true" /> 搜索</Button>
                </form>
                {loading ? <p className="equipment-history-message" role="status">正在读取{kindName}…</p> : loadError ? (
                  <div className="equipment-inspection-error" role="alert">
                    {loadError}
                    <Button type="button" variant="outline" size="sm" onClick={() => readPage(query.search, query.page)}>重试</Button>
                  </div>
                ) : listing && matching?.length ? (
                  <>
                    <fieldset className="equipment-inspection-options" disabled={locked}>
                      <legend className="sr-only">{choosingDevice ? '可关联设备' : '未关联维修单'}</legend>
                      {matching.map((item) => {
                        const repair = 'repairNumber' in item ? item : null;
                        const asset = 'suggested' in item ? item : null;
                        const title = repair ? [repair.repairNumber, repair.deviceName].filter(Boolean).join(' · ') || '未填写单号的维修记录' : asset?.name || '未命名设备';
                        const meta = repair ? [repair.building, repair.deviceCode, repair.status, repair.needsClosure ? '待结案' : '', faultTime(repair.faultAt)]
                          : [asset?.building, asset?.code, asset?.model, asset?.suggested ? '匹配设备信息' : ''];
                        const checked = asset ? selectedDevices.some((device) => device.id === asset.id) : selection?.id === item.id;
                        return (
                          <label className="equipment-inspection-option" key={item.id}>
                            {asset ? (
                              <input type="checkbox" name="equipment-repair-target" value={asset.id} checked={checked}
                                disabled={!checked && (atLimit || Boolean(selectedBuilding && selectedBuilding !== asset.building))}
                                onChange={() => toggleDevice(asset)} />
                            ) : (
                              <input type="radio" name="equipment-unbound-repair" value={item.id} checked={checked}
                                onChange={() => { setSelection(repair); setSaveError(''); }} />
                            )}
                            <span>
                              <strong>{title}</strong>
                              <span className="equipment-inspection-option-meta">{meta.filter(Boolean).join(' · ')}</span>
                              {repair?.fault ? <span className="equipment-inspection-option-meta">{repair.fault}</span> : null}
                              {asset && assetIdentifiers(asset) ? <span className="equipment-inspection-option-meta">{assetIdentifiers(asset)}</span> : null}
                            </span>
                          </label>
                        );
                      })}
                    </fieldset>
                    <nav className="equipment-inspection-pagination" aria-label={`${kindName}分页`}>
                      <span>共 {listing.total} 条 · {listing.page} / {listing.totalPages}</span>
                      <Button type="button" variant="outline" size="icon-xs" aria-label={`上一页${kindName}`}
                        disabled={locked || listing.page <= 1} onClick={() => readPage(query.search, listing.page - 1)}>
                        <ChevronLeft aria-hidden="true" />
                      </Button>
                      <Button type="button" variant="outline" size="icon-xs" aria-label={`下一页${kindName}`}
                        disabled={locked || listing.page >= listing.totalPages} onClick={() => readPage(query.search, listing.page + 1)}>
                        <ChevronRight aria-hidden="true" />
                      </Button>
                    </nav>
                  </>
                ) : <p className="equipment-history-message" role="status">{query.search ? `没有匹配的${kindName}` : choosingDevice ? '当前没有可关联设备' : '没有可关联的未绑定维修单'}</p>}
                {assetId && selection ? (
                  <section className="equipment-inspection-preview" aria-label="关联预览">
                    <h3>{[selection.repairNumber, selection.deviceName, selection.deviceCode].filter(Boolean).join(' · ') || '确认关联信息'}</h3>
                    <p>只更新台账关联，不修改原维修内容。</p>
                  </section>
                ) : null}
                {saveError ? <p className="equipment-inspection-error" role="alert">{saveError}</p> : null}
              </div>
              {choosingDevice ? (
                <section className="equipment-inspection-preview equipment-repair-binding-selected" aria-label="关联预览">
                  <h3 aria-live="polite">已选 {selectedDevices.length} 台设备{selectedBuilding ? ` · ${selectedBuilding}` : ''}</h3>
                  {!selectedDevices.length ? <p>勾选设备后在此显示，可逐台取消。</p> : null}
                  {atLimit ? <p>已达到单次关联上限，可移除后再选。</p> : null}
                  {selectedDevices.length ? <ul aria-label="已选设备">
                    {selectedDevices.map((device) => (
                      <li key={device.id}>
                        <div>
                          <strong>{[device.name, device.code, device.model].filter(Boolean).join(' · ') || '未命名设备'}</strong>
                          {assetIdentifiers(device) ? <p>{assetIdentifiers(device)}</p> : null}
                        </div>
                        <Button type="button" variant="ghost" size="sm" disabled={locked}
                          aria-label={`移除 ${device.code || device.name}`} onClick={(event) => {
                            const row = event.currentTarget.closest('li');
                            const neighbor = (row?.nextElementSibling || row?.previousElementSibling)?.querySelector<HTMLButtonElement>('button');
                            (neighbor || searchInput.current)?.focus({ preventScroll: true });
                            toggleDevice(device);
                          }}><X aria-hidden="true" /> 取消</Button>
                      </li>
                    ))}
                  </ul> : null}
                </section>
              ) : null}
            </>
          )}
        </div>
        <footer className="equipment-ledger-dialog-footer equipment-inspection-footer">
          <Button type="button" variant="outline" disabled={saving} onClick={close}>关闭</Button>
          {choosingDevice && !bound ? (
            <Button type="button" variant="outline" disabled={locked} onClick={returnToRepairs}>返回选单</Button>
          ) : null}
          {bound ? !assetId ? (
            <Button type="button" onClick={returnToRepairs}>继续关联</Button>
          ) : null : !assetId && !choosingDevice ? (
            <Button type="button" disabled={!selection || loading} onClick={goToDevices}><ChevronRight aria-hidden="true" /> 选择设备</Button>
          ) : (
            <Button type="button" disabled={(choosingDevice ? !selectedDevices.length : !selection) || loading || saving} onClick={() => { void save(); }}>
              <Link2 aria-hidden="true" /> {saving ? '正在保存并核对…' : needsCheck ? '重新核对关联' : '确认关联维修单'}
            </Button>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
