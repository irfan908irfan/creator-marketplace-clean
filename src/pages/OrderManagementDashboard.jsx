import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  MAX_ADDRESSES_PER_CUSTOMER,
  SUBSCRIPTION_PLANS,
  PAYOUT_METHOD_TYPES,
  isValidEmail,
  isValidPhone,
  normalizeDefaultAddresses,
  mapCustomerAddressToOrderShipping,
  normalizeCreatorSubscription,
  normalizeAndValidatePayoutMethod
} from '../utils/userAccountUtils';

const formatPaisa = (minor) => {
  const safe = Number.isFinite(minor) ? minor : 0;
  return `PKR ${(safe / 100).toLocaleString('en-PK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
};

const EMPTY_ADDR = {
  label: 'Office',
  recipientName: 'Zainab Tariq',
  phone: '03219876543',
  line1: '',
  line2: '',
  city: 'Faisalabad',
  province: 'Punjab',
  postalCode: '38000',
  country: 'Pakistan',
  isDefault: false
};

export default function AccountProfileManager({ onSelectShippingSnapshot }) {
  const [mode, setMode] = useState('customer');
  const [feedback, setFeedback] = useState(null);
  const alertTimerRef = useRef(null);

  const [customerName, setCustomerName] = useState('Zainab Tariq');
  const [customerEmail, setCustomerEmail] = useState('zainab@example.com');
  const [addresses, setAddresses] = useState(() =>
    normalizeDefaultAddresses([
      {
        _id: 'addr_1',
        label: 'Home',
        recipientName: 'Zainab Tariq',
        phone: '+92 300 4567890',
        line1: 'House 12, Block D, Satellite Town',
        line2: 'Near Masjid Bilal',
        city: 'Faisalabad',
        province: 'Punjab',
        postalCode: '38000',
        country: 'Pakistan',
        isDefault: true
      }
    ])
  );

  const [editingAddrId, setEditingAddrId] = useState(null);
  const [addrForm, setAddrForm] = useState(EMPTY_ADDR);

  const [creator, setCreator] = useState(() => ({
    storeSlug: 'noor-threads',
    storeName: 'Noor Threads Studio',
    ownerName: 'Noor Fatima',
    email: 'noor@threads.pk',
    phone: '03001122334',
    accountStatus: 'Active',
    isVerified: true,
    subscription: normalizeCreatorSubscription({
      planCode: 'PRO',
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 86400000 * 20).toISOString(),
      autoRenew: true
    }),
    payoutMethod: {
      methodType: 'JAZZCASH',
      accountTitle: 'NOOR FATIMA',
      mobileAccount: '03001122334',
      bankName: '',
      ibanOrAccount: '',
      isConfigured: true,
      isVerified: true
    },
    pendingBalance: 150000,
    earningsBalance: 485000,
    payoutLockedBalance: 50000,
    platformAdjustmentBalance: 0
  }));

  const showMsg = useCallback((type, text) => {
    if (alertTimerRef.current) clearTimeout(alertTimerRef.current);
    setFeedback({ type, text });
    alertTimerRef.current = setTimeout(() => setFeedback(null), 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (alertTimerRef.current) clearTimeout(alertTimerRef.current);
    };
  }, []);

  const availablePayoutMinor = useMemo(
    () =>
      Math.max(
        0,
        (creator.earningsBalance || 0) -
          (creator.payoutLockedBalance || 0) -
          (creator.platformAdjustmentBalance || 0)
      ),
    [
      creator.earningsBalance,
      creator.payoutLockedBalance,
      creator.platformAdjustmentBalance
    ]
  );

  const handleSaveCustomerProfile = () => {
    if (!customerName.trim()) {
      showMsg('error', 'Customer name is required.');
      return;
    }
    if (!isValidEmail(customerEmail)) {
      showMsg('error', 'Enter a valid customer email address.');
      return;
    }
    showMsg('success', 'Customer profile details updated.');
  };

  const startEditAddress = (addr) => {
    setEditingAddrId(addr._id);
    setAddrForm({
      label: addr.label || 'Home',
      recipientName: addr.recipientName || '',
      phone: addr.phone || '',
      line1: addr.line1 || '',
      line2: addr.line2 || '',
      city: addr.city || '',
      province: addr.province || 'Punjab',
      postalCode: addr.postalCode || '',
      country: addr.country || 'Pakistan',
      isDefault: Boolean(addr.isDefault)
    });
  };

  const cancelEditAddress = () => {
    setEditingAddrId(null);
    setAddrForm({ ...EMPTY_ADDR, recipientName: customerName });
  };

  const handleSaveAddress = (e) => {
    e.preventDefault();
    if (!editingAddrId && addresses.length >= MAX_ADDRESSES_PER_CUSTOMER) {
      showMsg(
        'error',
        `Maximum ${MAX_ADDRESSES_PER_CUSTOMER} addresses allowed.`
      );
      return;
    }
    if (
      !addrForm.recipientName.trim() ||
      !addrForm.line1.trim() ||
      !addrForm.city.trim()
    ) {
      showMsg(
        'error',
        'Recipient name, address line 1, and city are required.'
      );
      return;
    }
    if (!isValidPhone(addrForm.phone)) {
      showMsg('error', 'Enter a valid phone number.');
      return;
    }

    const nextList = editingAddrId
      ? addresses.map((a) =>
          a._id === editingAddrId ? { ...a, ...addrForm } : a
        )
      : [...addresses, { ...addrForm, _id: `addr_${Date.now()}` }];

    setAddresses(normalizeDefaultAddresses(nextList));
    setEditingAddrId(null);
    setAddrForm({
      ...EMPTY_ADDR,
      recipientName: customerName,
      line1: '',
      line2: ''
    });
    showMsg(
      'success',
      editingAddrId ? 'Address updated.' : 'Address saved and normalized.'
    );
  };

  const handleSetDefault = (id) => {
    const updated = normalizeDefaultAddresses(
      addresses.map((a) => ({ ...a, isDefault: a._id === id }))
    );
    setAddresses(updated);
    showMsg('success', 'Default shipping address updated.');
  };

  const handleDeleteAddress = (id) => {
    if (editingAddrId === id) {
      cancelEditAddress();
    }
    const filtered = normalizeDefaultAddresses(
      addresses.filter((a) => a._id !== id)
    );
    setAddresses(filtered);
    showMsg('info', 'Address removed.');
  };

  const handleUseForOrder = (addr) => {
    try {
      const snapshot = mapCustomerAddressToOrderShipping(addr);
      if (onSelectShippingSnapshot) {
        onSelectShippingSnapshot(snapshot);
      }
      showMsg(
        'success',
        `Shipping snapshot prepared for ${snapshot.fullName} (${snapshot.city}).`
      );
    } catch (err) {
      showMsg('error', err.message);
    }
  };

  const handlePlanChange = (plan) => {
    setCreator((prev) => ({
      ...prev,
      subscription: normalizeCreatorSubscription({
        ...prev.subscription,
        planCode: plan,
        status: 'ACTIVE',
        expiresAt:
          plan === 'FREE'
            ? null
            : new Date(Date.now() + 86400000 * 30).toISOString()
      })
    }));
    showMsg('success', `Subscription plan switched to ${plan}.`);
  };

  const handleSavePayoutMethod = (e) => {
    e.preventDefault();
    const check = normalizeAndValidatePayoutMethod(creator.payoutMethod);
    if (!check.valid) {
      showMsg('error', check.error);
      return;
    }
    setCreator((prev) => ({
      ...prev,
      payoutMethod: { ...check.data, isConfigured: true }
    }));
    showMsg(
      'success',
      `Payout method (${check.data.methodType}) validated & saved.`
    );
  };

  return (
    <div style={styles.wrap}>
      <div style={styles.topBar}>
        <div>
          <h2 style={{ margin: 0 }}>
            Account, Addresses & Creator Payout Settings
          </h2>
          <small style={{ color: '#64748b' }}>
            PK Mobile Normalization • Address Book (Max{' '}
            {MAX_ADDRESSES_PER_CUSTOMER}) • Payouts
          </small>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            style={mode === 'customer' ? styles.btnActive : styles.btn}
            onClick={() => setMode('customer')}
          >
            Customer Profile & Addresses
          </button>
          <button
            type="button"
            style={mode === 'creator' ? styles.btnActive : styles.btn}
            onClick={() => setMode('creator')}
          >
            Creator Store & Payouts
          </button>
        </div>
      </div>

      {feedback && (
        <div
          style={{
            ...styles.alert,
            background:
              feedback.type === 'error'
                ? '#fee2e2'
                : feedback.type === 'info'
                  ? '#e0f2fe'
                  : '#dcfce7',
            color:
              feedback.type === 'error'
                ? '#991b1b'
                : feedback.type === 'info'
                  ? '#075985'
                  : '#166534'
          }}
        >
          {feedback.text}
        </div>
      )}

      {mode === 'customer' ? (
        <div style={styles.grid}>
          <div style={styles.card}>
            <h3 style={styles.title}>
              Saved Addresses ({addresses.length}/{MAX_ADDRESSES_PER_CUSTOMER})
            </h3>
            <p style={{ fontSize: '13px', color: '#475569', marginTop: 0 }}>
              {customerName} • {customerEmail}
            </p>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
              <input
                style={styles.input}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="Customer Name"
              />
              <input
                style={styles.input}
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
                placeholder="Email"
              />
              <button
                type="button"
                style={styles.miniBtn}
                onClick={handleSaveCustomerProfile}
              >
                Save
              </button>
            </div>

            {addresses.length === 0 ? (
              <p style={{ fontSize: '13px', color: '#64748b' }}>
                No saved addresses yet.
              </p>
            ) : (
              addresses.map((addr) => (
                <div key={addr._id} style={styles.addrCard}>
                  <div
                    style={{ display: 'flex', justifyContent: 'space-between' }}
                  >
                    <strong>
                      {addr.label} — {addr.recipientName}
                    </strong>
                    {addr.isDefault && <span style={styles.badge}>Default</span>}
                  </div>
                  <div
                    style={{
                      fontSize: '13px',
                      color: '#334155',
                      margin: '4px 0'
                    }}
                  >
                    {addr.line1}
                    {addr.line2 ? `, ${addr.line2}` : ''}, {addr.city},{' '}
                    {addr.province}
                    {addr.postalCode ? ` (${addr.postalCode})` : ''}
                  </div>
                  <div style={{ fontSize: '12px', color: '#64748b' }}>
                    Phone: {addr.phone}
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      gap: '8px',
                      marginTop: '8px',
                      flexWrap: 'wrap'
                    }}
                  >
                    <button
                      type="button"
                      style={styles.miniBtn}
                      onClick={() => startEditAddress(addr)}
                    >
                      Edit
                    </button>
                    {!addr.isDefault && (
                      <button
                        type="button"
                        style={styles.miniBtn}
                        onClick={() => handleSetDefault(addr._id)}
                      >
                        Make Default
                      </button>
                    )}
                    <button
                      type="button"
                      style={styles.miniBtn}
                      onClick={() => handleUseForOrder(addr)}
                    >
                      Use for Checkout
                    </button>
                    <button
                      type="button"
                      style={{ ...styles.miniBtn, color: '#b91c1c' }}
                      onClick={() => handleDeleteAddress(addr._id)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <form onSubmit={handleSaveAddress} style={styles.card}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '10px'
              }}
            >
              <h3 style={{ ...styles.title, margin: 0 }}>
                {editingAddrId ? 'Edit Address' : 'Add New Address'}
              </h3>
              {editingAddrId && (
                <button
                  type="button"
                  style={styles.miniBtn}
                  onClick={cancelEditAddress}
                >
                  Cancel
                </button>
              )}
            </div>

            <div style={styles.formGrid}>
              <input
                style={styles.input}
                placeholder="Label (Home / Office)"
                value={addrForm.label}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, label: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="Recipient Name"
                value={addrForm.recipientName}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, recipientName: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="Phone (03XXXXXXXXX)"
                value={addrForm.phone}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, phone: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="City"
                value={addrForm.city}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, city: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="Province (e.g. Punjab)"
                value={addrForm.province}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, province: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="Postal Code"
                value={addrForm.postalCode}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, postalCode: e.target.value })
                }
              />
            </div>
            <input
              style={{ ...styles.input, marginTop: '10px' }}
              placeholder="Street / House / Line 1"
              value={addrForm.line1}
              onChange={(e) =>
                setAddrForm({ ...addrForm, line1: e.target.value })
              }
            />
            <input
              style={{ ...styles.input, marginTop: '10px' }}
              placeholder="Line 2 / Landmark (Optional)"
              value={addrForm.line2}
              onChange={(e) =>
                setAddrForm({ ...addrForm, line2: e.target.value })
              }
            />
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                marginTop: '10px',
                fontSize: '13px'
              }}
            >
              <input
                type="checkbox"
                checked={addrForm.isDefault}
                onChange={(e) =>
                  setAddrForm({ ...addrForm, isDefault: e.target.checked })
                }
              />
              Set as default address
            </label>
            <button type="submit" style={styles.saveBtn}>
              {editingAddrId ? 'Update Address' : 'Add Address'}
            </button>
          </form>
        </div>
      ) : (
        <div style={styles.grid}>
          <div style={styles.card}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                marginBottom: '8px'
              }}
            >
              <h3 style={{ ...styles.title, margin: 0 }}>
                {creator.storeName} (<code>/{creator.storeSlug}</code>)
              </h3>
              <span style={styles.badge}>
                {creator.isVerified ? 'Verified' : 'Unverified'}
              </span>
            </div>
            <div
              style={{
                fontSize: '13px',
                color: '#475569',
                marginBottom: '12px'
              }}
            >
              Owner: <b>{creator.ownerName}</b> • Status:{' '}
              <b>{creator.accountStatus}</b>
            </div>

            <div style={styles.balanceGrid}>
              <div style={styles.balBox}>
                <small>Available for Payout</small>
                <strong style={{ color: '#15803d' }}>
                  {formatPaisa(availablePayoutMinor)}
                </strong>
              </div>
              <div style={styles.balBox}>
                <small>Pending Balance</small>
                <strong>{formatPaisa(creator.pendingBalance)}</strong>
              </div>
              <div style={styles.balBox}>
                <small>Payout Locked</small>
                <strong>{formatPaisa(creator.payoutLockedBalance)}</strong>
              </div>
            </div>

            <div style={{ marginTop: '14px' }}>
              <label style={styles.label}>
                Subscription Plan ({creator.subscription.status})
              </label>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {SUBSCRIPTION_PLANS.map((plan) => (
                  <button
                    key={plan}
                    type="button"
                    style={
                      creator.subscription.planCode === plan
                        ? styles.btnActive
                        : styles.btn
                    }
                    onClick={() => handlePlanChange(plan)}
                  >
                    {plan}
                  </button>
                ))}
              </div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginTop: '10px',
                  fontSize: '12px',
                  color: '#475569'
                }}
              >
                <span>
                  Expires:{' '}
                  {creator.subscription.expiresAt
                    ? new Date(
                        creator.subscription.expiresAt
                      ).toLocaleDateString()
                    : 'Never (FREE)'}
                </span>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    cursor: 'pointer'
                  }}
                >
                  <input
                    type="checkbox"
                    checked={creator.subscription.autoRenew}
                    onChange={(e) =>
                      setCreator((prev) => ({
                        ...prev,
                        subscription: {
                          ...prev.subscription,
                          autoRenew: e.target.checked
                        }
                      }))
                    }
                  />
                  Auto-Renew
                </label>
              </div>
            </div>
          </div>

          <form onSubmit={handleSavePayoutMethod} style={styles.card}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '10px'
              }}
            >
              <h3 style={{ ...styles.title, margin: 0 }}>
                Payout Destination Configuration
              </h3>
              <small style={{ color: '#475569', fontWeight: 600 }}>
                {creator.payoutMethod.isConfigured
                  ? 'Configured'
                  : 'Not Configured'}
              </small>
            </div>
            <label style={styles.label}>Method Type</label>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
              {PAYOUT_METHOD_TYPES.map((mt) => (
                <button
                  key={mt}
                  type="button"
                  style={
                    creator.payoutMethod.methodType === mt
                      ? styles.btnActive
                      : styles.btn
                  }
                  onClick={() =>
                    setCreator((prev) => ({
                      ...prev,
                      payoutMethod: { ...prev.payoutMethod, methodType: mt }
                    }))
                  }
                >
                  {mt}
                </button>
              ))}
            </div>

            <label style={styles.label}>Account Title</label>
            <input
              style={{ ...styles.input, marginBottom: '10px' }}
              value={creator.payoutMethod.accountTitle}
              onChange={(e) =>
                setCreator((prev) => ({
                  ...prev,
                  payoutMethod: {
                    ...prev.payoutMethod,
                    accountTitle: e.target.value
                  }
                }))
              }
            />

            {creator.payoutMethod.methodType === 'BANK_TRANSFER' ? (
              <div style={styles.formGrid}>
                <input
                  style={styles.input}
                  placeholder="Bank Name (e.g. Meezan Bank)"
                  value={creator.payoutMethod.bankName}
                  onChange={(e) =>
                    setCreator((prev) => ({
                      ...prev,
                      payoutMethod: {
                        ...prev.payoutMethod,
                        bankName: e.target.value
                      }
                    }))
                  }
                />
                <input
                  style={styles.input}
                  placeholder="IBAN / Account Number"
                  value={creator.payoutMethod.ibanOrAccount}
                  onChange={(e) =>
                    setCreator((prev) => ({
                      ...prev,
                      payoutMethod: {
                        ...prev.payoutMethod,
                        ibanOrAccount: e.target.value
                      }
                    }))
                  }
                />
              </div>
            ) : (
              <div>
                <label style={styles.label}>
                  Mobile Wallet Number (03XXXXXXXXX)
                </label>
                <input
                  style={styles.input}
                  placeholder="03001234567"
                  value={creator.payoutMethod.mobileAccount}
                  onChange={(e) =>
                    setCreator((prev) => ({
                      ...prev,
                      payoutMethod: {
                        ...prev.payoutMethod,
                        mobileAccount: e.target.value
                      }
                    }))
                  }
                />
              </div>
            )}

            <button type="submit" style={styles.saveBtn}>
              Save Payout Method
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

const styles = {
  wrap: {
    fontFamily: 'system-ui, -apple-system, sans-serif',
    maxWidth: '1040px',
    margin: '0 auto',
    padding: '16px',
    color: '#0f172a'
  },
  topBar: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '12px',
    marginBottom: '16px'
  },
  alert: {
    padding: '10px 14px',
    borderRadius: '8px',
    marginBottom: '12px',
    fontSize: '13px',
    fontWeight: 600
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
    gap: '16px'
  },
  card: {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '12px',
    padding: '16px'
  },
  title: { marginTop: 0, marginBottom: '10px', fontSize: '16px' },
  addrCard: {
    padding: '10px',
    borderRadius: '8px',
    border: '1px solid #e2e8f0',
    background: '#f8fafc',
    marginBottom: '10px'
  },
  badge: {
    fontSize: '11px',
    background: '#dbeafe',
    color: '#1d4ed8',
    padding: '2px 8px',
    borderRadius: '999px',
    fontWeight: 700
  },
  formGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '10px'
  },
  input: {
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    fontSize: '14px',
    width: '100%',
    boxSizing: 'border-box'
  },
  label: {
    display: 'block',
    fontSize: '12px',
    fontWeight: 600,
    marginBottom: '4px',
    color: '#475569'
  },
  btn: {
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: '13px'
  },
  btnActive: {
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #0f172a',
    background: '#0f172a',
    color: '#fff',
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: '13px'
  },
  miniBtn: {
    padding: '4px 8px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    cursor: 'pointer',
    fontSize: '12px'
  },
  saveBtn: {
    marginTop: '12px',
    width: '100%',
    padding: '10px',
    borderRadius: '8px',
    border: 'none',
    background: '#2563eb',
    color: '#fff',
    fontWeight: 700,
    cursor: 'pointer'
  },
  balanceGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: '8px'
  },
  balBox: {
    padding: '8px',
    borderRadius: '8px',
    background: '#f8fafc',
    border: '1px solid #e2e8f0',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px'
  }
};
