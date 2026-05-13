import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card } from '../components/Card';
import { Badge } from '../components/Badge';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useKubeListWatch } from '../hooks/useKubeListWatch';
import { kubeFetch, type GroupVersionResource } from '../lib/kube/client';
import { ArrowLeft, ArrowRight, Check, Layers, Zap } from 'lucide-react';

const RESOURCE_CLASSES_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'resourceclasses',
};

const RESOURCE_CLAIMS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'resourceclaims',
};

const APPLICATIONS_GVR: GroupVersionResource = {
  group: 'distributed-core.dev',
  version: 'v1alpha1',
  resource: 'applications',
};

interface ResourceClass {
  metadata?: { name?: string };
  spec?: { provisioner?: string; allowedSizes?: string[]; description?: string };
}

interface Application {
  metadata?: { name?: string };
  spec?: { displayName?: string };
  status?: { phase?: string };
}

interface ResourceClaim {
  metadata?: { name?: string };
  status?: { phase?: string; endpoint?: string };
}

type Step = 1 | 2 | 3;

export function ResourceProvisionPage() {
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>(1);
  const [selectedClass, setSelectedClass] = useState<ResourceClass | null>(null);
  const [selectedSize, setSelectedSize] = useState<string>('');
  const [claimName, setClaimName] = useState('');
  const [ownerApp, setOwnerApp] = useState<string>('');
  const [configValues, setConfigValues] = useState<Record<string, string>>({});

  const [provisioning, setProvisioning] = useState(false);
  const [provisionedName, setProvisionedName] = useState<string | null>(null);
  const [provisionPhase, setProvisionPhase] = useState<string | null>(null);
  const [provisionError, setProvisionError] = useState<string | null>(null);

  const { items: classes, loading: classLoading } = useKubeListWatch<ResourceClass>(RESOURCE_CLASSES_GVR);
  const { items: apps } = useKubeListWatch<Application>(APPLICATIONS_GVR);

  // Reset size when class changes
  useEffect(() => {
    if (selectedClass) {
      setSelectedSize(selectedClass.spec?.allowedSizes?.[0] ?? '');
    }
  }, [selectedClass]);

  // Poll ResourceClaim status after provision
  useEffect(() => {
    if (!provisionedName || provisionPhase === 'Bound' || provisionPhase === 'Failed') return;
    const t = setTimeout(async () => {
      try {
        const claim = await kubeFetch<ResourceClaim>(RESOURCE_CLAIMS_GVR, 'get', { name: provisionedName });
        const phase = claim.status?.phase ?? null;
        setProvisionPhase(phase);
        if (phase === 'Bound') setTimeout(() => navigate('/resources'), 1500);
      } catch { /* ignore transient errors */ }
    }, 2000);
    return () => clearTimeout(t);
  }, [provisionedName, provisionPhase, navigate]);

  if (classLoading) return <LoadingSpinner />;

  async function handleProvision() {
    if (!selectedClass?.metadata?.name) return;
    setProvisioning(true);
    setProvisionError(null);
    setProvisionPhase('Pending');
    const name = claimName.trim() || `${selectedClass.metadata.name}-${Date.now()}`;
    const body = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'ResourceClaim',
      metadata: { name },
      spec: {
        kind: selectedClass.spec?.provisioner?.split('/').pop() ?? selectedClass.metadata.name,
        resourceClassName: selectedClass.metadata.name,
        ...(selectedSize ? { size: selectedSize } : {}),
        ...(ownerApp ? { consumers: [ownerApp] } : {}),
        ...(Object.keys(configValues).length > 0 ? { config: configValues } : {}),
      },
    };
    try {
      await kubeFetch<ResourceClaim>(RESOURCE_CLAIMS_GVR, 'create', { body });
      setProvisionedName(name);
    } catch (err) {
      setProvisionError(err instanceof Error ? err.message : 'Provisioning failed');
      setProvisionPhase('Failed');
      setProvisioning(false);
    }
  }

  return (
    <div className="space-y-6" data-testid="provision-page">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button
          onClick={() => step === 1 ? navigate('/resources') : setStep((s) => (s - 1) as Step)}
          className="flex h-8 w-8 items-center justify-center rounded-md border border-gray-700 text-gray-400 transition-colors hover:border-gray-600 hover:text-gray-200"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div>
          <h2 className="text-lg font-semibold text-gray-100">Provision Resource</h2>
          <p className="text-sm text-gray-500">Step {step} of 3</p>
        </div>
      </div>

      {/* Progress */}
      <div className="flex gap-2">
        {[1, 2, 3].map((s) => (
          <div key={s} className={`h-1 flex-1 rounded-full transition-colors ${s <= step ? 'bg-brand-500' : 'bg-gray-800'}`} />
        ))}
      </div>

      {/* Step 1: Pick ResourceClass */}
      {step === 1 && (
        <div className="space-y-4">
          <div>
            <h3 className="text-sm font-medium text-gray-200">Select Resource Class</h3>
            <p className="text-xs text-gray-500 mt-0.5">Choose the type of infrastructure resource to provision</p>
          </div>
          {classes.length === 0 ? (
            <Card className="text-center py-8">
              <p className="text-gray-400">No ResourceClasses found — apply a class manifest first.</p>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {classes.map((cls) => {
                const name = cls.metadata?.name ?? '—';
                const provisioner = cls.spec?.provisioner ?? name;
                return (
                  <button
                    key={name}
                    onClick={() => { setSelectedClass(cls); setStep(2); }}
                    className={`text-left rounded-xl border p-4 transition-all hover:border-brand-600/40 hover:bg-surface-2 ${
                      selectedClass?.metadata?.name === name
                        ? 'border-brand-500 bg-brand-600/10'
                        : 'border-gray-800 bg-surface-1'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-gray-300">
                        <Layers className="h-6 w-6" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <span className="text-sm font-medium text-gray-200">{name}</span>
                        <p className="mt-1 text-xs text-gray-500 break-all">{provisioner}</p>
                        {cls.spec?.allowedSizes && (
                          <p className="mt-1 text-xs text-gray-400">
                            {cls.spec.allowedSizes.length} size{cls.spec.allowedSizes.length !== 1 ? 's' : ''} available
                          </p>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Step 2: Configure */}
      {step === 2 && selectedClass && (
        <div className="space-y-6">
          <Card className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-gray-300">
              <Layers className="h-6 w-6" />
            </div>
            <div>
              <p className="text-sm font-medium text-gray-200">{selectedClass.metadata?.name}</p>
              <p className="text-xs text-gray-500">{selectedClass.spec?.provisioner}</p>
            </div>
          </Card>

          {/* Claim name */}
          <div>
            <h3 className="text-sm font-medium text-gray-200 mb-2">Claim Name <span className="text-gray-500 font-normal">(optional)</span></h3>
            <input
              type="text"
              value={claimName}
              onChange={(e) => setClaimName(e.target.value)}
              placeholder={`${selectedClass.metadata?.name}-…`}
              className="w-full max-w-sm rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200 placeholder-gray-600 outline-none focus:border-brand-500"
            />
          </div>

          {/* Size selection */}
          {(selectedClass.spec?.allowedSizes?.length ?? 0) > 0 && (
            <div>
              <h3 className="text-sm font-medium text-gray-200 mb-3">Size</h3>
              <div className="flex flex-wrap gap-2">
                {selectedClass.spec!.allowedSizes!.map((s) => (
                  <button
                    key={s}
                    onClick={() => setSelectedSize(s)}
                    className={`rounded-lg border px-4 py-2 text-sm font-medium transition-colors ${
                      selectedSize === s
                        ? 'border-brand-500 bg-brand-600/15 text-brand-400'
                        : 'border-gray-700 bg-surface-2 text-gray-400 hover:border-gray-600'
                    }`}
                  >
                    {s}
                    {selectedSize === s && <Check className="inline h-3 w-3 ml-1.5" />}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Config (free-form key-value) */}
          <div>
            <h3 className="text-sm font-medium text-gray-200 mb-2">Configuration <span className="text-gray-500 font-normal">(key=value pairs)</span></h3>
            <textarea
              rows={4}
              value={Object.entries(configValues).map(([k, v]) => `${k}=${v}`).join('\n')}
              onChange={(e) => {
                const vals: Record<string, string> = {};
                for (const line of e.target.value.split('\n')) {
                  const idx = line.indexOf('=');
                  if (idx > 0) vals[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
                }
                setConfigValues(vals);
              }}
              placeholder="key=value"
              className="w-full rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 font-mono text-xs text-gray-200 placeholder-gray-600 outline-none focus:border-brand-500"
            />
          </div>

          {/* Owner app */}
          <div>
            <h3 className="text-sm font-medium text-gray-200 mb-2">Owner Application</h3>
            <select
              value={ownerApp}
              onChange={(e) => setOwnerApp(e.target.value)}
              className="w-full max-w-sm rounded-lg border border-gray-700 bg-surface-2 px-3 py-2 text-sm text-gray-200 outline-none focus:border-brand-500"
            >
              <option value="">Select application…</option>
              {apps.map((a) => (
                <option key={a.metadata?.name} value={a.metadata?.name ?? ''}>{a.spec?.displayName ?? a.metadata?.name}</option>
              ))}
            </select>
          </div>

          <div className="flex justify-end">
            <button
              onClick={() => setStep(3)}
              className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-brand-500"
            >
              Review
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Step 3: Review & Provision */}
      {step === 3 && selectedClass && (
        <div className="space-y-6">
          {provisioning ? (
            <Card className="text-center py-12">
              <div className="flex flex-col items-center gap-4">
                {provisionPhase === 'Failed' ? (
                  <>
                    <div className="flex h-12 w-12 items-center justify-center rounded-full bg-red-500/15">
                      <Zap className="h-6 w-6 text-red-400" />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-gray-200">Provisioning Failed</p>
                      {provisionError && <p className="mt-1 text-xs text-gray-500">{provisionError}</p>}
                    </div>
                    <button
                      onClick={() => { setProvisioning(false); setProvisionPhase(null); setProvisionedName(null); }}
                      className="mt-2 rounded-md bg-surface-2 px-4 py-2 text-sm text-gray-300"
                    >
                      Try Again
                    </button>
                  </>
                ) : provisionPhase === 'Bound' ? (
                  <>
                    <div className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/15">
                      <Check className="h-6 w-6 text-emerald-400" />
                    </div>
                    <p className="text-sm font-medium text-gray-200">ResourceClaim created — redirecting…</p>
                    <Badge variant="success">Bound</Badge>
                  </>
                ) : (
                  <>
                    <div className="h-10 w-10 animate-spin rounded-full border-2 border-gray-700 border-t-brand-500" />
                    <p className="text-sm font-medium text-gray-200">{provisionPhase ?? 'Pending'}…</p>
                    <p className="text-xs text-gray-500">Waiting for the operator to reconcile the claim</p>
                  </>
                )}
              </div>
            </Card>
          ) : (
            <>
              <h3 className="text-sm font-medium text-gray-200">Review Configuration</h3>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Card>
                  <p className="text-xs font-medium uppercase tracking-wider text-gray-500 mb-3">Resource Class</p>
                  <p className="text-sm font-medium text-gray-200">{selectedClass.metadata?.name}</p>
                  <p className="text-xs text-gray-500 mt-0.5">{selectedClass.spec?.provisioner}</p>
                </Card>
                {selectedSize && (
                  <Card>
                    <p className="text-xs font-medium uppercase tracking-wider text-gray-500 mb-3">Size</p>
                    <p className="text-sm font-medium text-gray-200">{selectedSize}</p>
                  </Card>
                )}
                {claimName && (
                  <Card>
                    <p className="text-xs font-medium uppercase tracking-wider text-gray-500 mb-3">Claim Name</p>
                    <p className="text-sm font-mono text-gray-200">{claimName}</p>
                  </Card>
                )}
                {ownerApp && (
                  <Card>
                    <p className="text-xs font-medium uppercase tracking-wider text-gray-500 mb-3">Owner</p>
                    <p className="text-sm text-gray-200">{ownerApp}</p>
                  </Card>
                )}
                {Object.keys(configValues).length > 0 && (
                  <Card>
                    <p className="text-xs font-medium uppercase tracking-wider text-gray-500 mb-3">Configuration</p>
                    <div className="space-y-1">
                      {Object.entries(configValues).map(([k, v]) => (
                        <div key={k} className="flex justify-between text-xs">
                          <span className="text-gray-500">{k}</span>
                          <span className="font-mono text-gray-300">{v}</span>
                        </div>
                      ))}
                    </div>
                  </Card>
                )}
              </div>
              <div className="flex justify-between">
                <button
                  onClick={() => setStep(2)}
                  className="inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm text-gray-400 hover:text-gray-200"
                >
                  <ArrowLeft className="h-4 w-4" />
                  Back
                </button>
                <button
                  onClick={handleProvision}
                  className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-6 py-2.5 text-sm font-medium text-white hover:bg-brand-500"
                >
                  <Zap className="h-4 w-4" />
                  Create ResourceClaim
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
