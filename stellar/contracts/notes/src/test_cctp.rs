#![cfg(test)]
extern crate std;

use super::*;
use k256::ecdsa::SigningKey;
use sha3::{Digest, Keccak256};
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env,
};
use std::vec::Vec as StdVec;

use crate::test::{MockOracle, MockOracleClient};

// ---- Stand-ins for Circle's three contracts -----------------------------------------------------------------

#[contract]
pub struct MockTransmitter;
#[contractimpl]
impl MockTransmitter {
    pub fn enable(env: Env, attester: BytesN<20>) {
        env.storage().persistent().set(&attester, &true);
    }
    pub fn use_nonce(env: Env, nonce: BytesN<32>) {
        env.storage().persistent().set(&nonce, &true);
    }
    pub fn is_nonce_used(env: Env, nonce: BytesN<32>) -> bool {
        env.storage().persistent().has(&nonce)
    }
    pub fn is_enabled_attester(env: Env, attester: BytesN<20>) -> bool {
        env.storage().persistent().has(&attester)
    }
    pub fn get_signature_threshold(_env: Env) -> Option<u32> {
        Some(2)
    }
}

/// Mints the message's amount less its fee to the recipient named in the hook, once per nonce. `short` makes it
/// mint that much less, to play a forwarder that does not deliver what the message says.
#[contract]
pub struct MockForwarder;
#[contractimpl]
impl MockForwarder {
    pub fn init(env: Env, usdc: Address, transmitter: Address) {
        env.storage().instance().set(&symbol_short!("usdc"), &usdc);
        env.storage().instance().set(&symbol_short!("tx"), &transmitter);
    }
    pub fn set_short(env: Env, short: i128) {
        env.storage().instance().set(&symbol_short!("short"), &short);
    }
    pub fn mint_and_forward(env: Env, message: Bytes, _attestation: Bytes) {
        let usdc: Address = env.storage().instance().get(&symbol_short!("usdc")).unwrap();
        let transmitter: Address = env.storage().instance().get(&symbol_short!("tx")).unwrap();
        let short: i128 = env.storage().instance().get(&symbol_short!("short")).unwrap_or(0);
        let t = MockTransmitterClient::new(&env, &transmitter);
        let nonce = BytesN::<32>::try_from(message.slice(12..44)).unwrap();
        assert!(!t.is_nonce_used(&nonce), "nonce already used");
        t.use_nonce(&nonce);
        let word = |at: u32| {
            let mut b = [0u8; 16];
            message.slice(at + 16..at + 32).copy_into_slice(&mut b);
            i128::from_be_bytes(b)
        };
        let amount = (word(148 + 68) - word(148 + 164)) * 10 - short;
        let to = Address::from_string_bytes(&message.slice(148 + 228 + 32..148 + 228 + 32 + 56));
        StellarAssetClient::new(&env, &usdc).mint(&to, &amount);
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sent {
    pub amount: i128,
    pub domain: u32,
    pub recipient: BytesN<32>,
    pub max_fee: i128,
    pub finality: u32,
}

/// Takes the caller's USDC through its allowance, as Circle's TokenMessengerMinter does, and records the burn.
#[contract]
pub struct MockMessenger;
#[contractimpl]
impl MockMessenger {
    pub fn set_fee(env: Env, fee: i128) {
        env.storage().instance().set(&symbol_short!("fee"), &fee);
    }
    pub fn last(env: Env) -> Option<Sent> {
        env.storage().instance().get(&symbol_short!("last"))
    }
    pub fn get_min_fee_amount(env: Env, _burn_token: Address, _amount: i128) -> i128 {
        env.storage().instance().get(&symbol_short!("fee")).unwrap_or(0)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_for_burn(
        env: Env,
        caller: Address,
        amount: i128,
        destination_domain: u32,
        mint_recipient: BytesN<32>,
        burn_token: Address,
        _destination_caller: BytesN<32>,
        max_fee: i128,
        min_finality_threshold: u32,
    ) {
        caller.require_auth();
        let me = env.current_contract_address();
        TokenClient::new(&env, &burn_token).transfer_from(&me, &caller, &me, &amount);
        env.storage().instance().set(
            &symbol_short!("last"),
            &Sent { amount, domain: destination_domain, recipient: mint_recipient, max_fee, finality: min_finality_threshold },
        );
    }
}

// ---- A world with a note and Circle's stand-ins ---------------------------------------------------------------

const T0: u64 = 1_800_000_000;
const USDC: i128 = 10_000_000; // Stellar's 7 decimals
const CCTP_USDC: u128 = 1_000_000; // a CCTP message's 6
const XLM: i128 = 10_000_000;
const PX: i128 = 100_000_000_000_000;
const BASE: u32 = 6;

struct World<'a> {
    env: Env,
    notes: NotesClient<'a>,
    oracle: MockOracleClient<'a>,
    #[allow(dead_code)]
    xlm_oracle: MockOracleClient<'a>,
    usdc: TokenClient<'a>,
    xlm: TokenClient<'a>,
    transmitter: MockTransmitterClient<'a>,
    forwarder: MockForwarderClient<'a>,
    messenger: MockMessengerClient<'a>,
    issuer: Address,
    keys: [SigningKey; 2],
}

fn eth_address(k: &SigningKey) -> [u8; 20] {
    let p = k.verifying_key().to_encoded_point(false);
    let h = Keccak256::digest(&p.as_bytes()[1..]);
    let mut a = [0u8; 20];
    a.copy_from_slice(&h[12..]);
    a
}

fn world<'a>() -> World<'a> {
    let env = Env::default();
    // Circle's stand-ins mint and move tokens inside other calls.
    env.mock_all_auths_allowing_non_root_auth();
    env.ledger().set_timestamp(T0);
    let admin = Address::generate(&env);
    let usdc_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm_id = env.register_stellar_asset_contract_v2(admin).address();
    let issuer = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc_id).mint(&issuer, &(10_000 * USDC));
    StellarAssetClient::new(&env, &xlm_id).mint(&issuer, &(100_000 * XLM));
    let transmitter = MockTransmitterClient::new(&env, &env.register(MockTransmitter, ()));
    let forwarder = MockForwarderClient::new(&env, &env.register(MockForwarder, ()));
    let messenger = MockMessengerClient::new(&env, &env.register(MockMessenger, ()));
    forwarder.init(&usdc_id, &transmitter.address);
    // Two attesters, in ascending order of address as an attestation lists them.
    let mut keys = [
        SigningKey::from_slice(&[7u8; 32]).unwrap(),
        SigningKey::from_slice(&[9u8; 32]).unwrap(),
    ];
    if eth_address(&keys[0]) > eth_address(&keys[1]) {
        keys.swap(0, 1);
    }
    for k in &keys {
        transmitter.enable(&BytesN::from_array(&env, &eth_address(k)));
    }
    let cfg = CctpConfig {
        usdc: usdc_id.clone(),
        forwarder: forwarder.address.clone(),
        transmitter: transmitter.address.clone(),
        messenger: messenger.address.clone(),
        domain: 27,
    };
    let notes = NotesClient::new(&env, &env.register(Notes, (Some(cfg),)));
    let oracle = MockOracleClient::new(&env, &env.register(MockOracle, ()));
    let xlm_oracle = MockOracleClient::new(&env, &env.register(MockOracle, ()));
    xlm_oracle.set(&T0, &PX);
    World {
        xlm_oracle,
        usdc: TokenClient::new(&env, &usdc_id),
        xlm: TokenClient::new(&env, &xlm_id),
        env,
        notes,
        oracle,
        transmitter,
        forwarder,
        messenger,
        issuer,
        keys,
    }
}

/// 10 USDC a unit, 5 units, two checks; 1,000 XLM locked.
fn issue(w: &World) -> u32 {
    w.notes.issue(&Terms {
        issuer: w.issuer.clone(),
        cash: w.usdc.address.clone(),
        collateral: w.xlm.address.clone(),
        collateral_amount: 1_000 * XLM,
        oracle: w.oracle.address.clone(),
        underlying: symbol_short!("BTC"),
        unit_price: 10 * USDC,
        cap: 5,
        strike_at: T0 + 600,
        observations: vec![&w.env, T0 + 1200, T0 + 1800],
        coupon: USDC / 3, // 0.3333333: does not divide into CCTP's 6 decimals
        coupon_barrier_bps: 7_000,
        autocall_bps: 20_000,
        barrier_bps: 6_000,
        grace: 300,
        collateral_oracle: w.xlm_oracle.address.clone(),
        collateral_asset: symbol_short!("XLM"),
        haircut_bps: 8_000,
        initial_bps: 15_000,
        maintenance_bps: 12_000,
        stall_after: 3_600,
        delivery: None,
    })
}

fn strkey(env: &Env, a: &Address) -> StdVec<u8> {
    let mut b = [0u8; 56];
    a.to_string().copy_into_slice(&mut b);
    let _ = env;
    b.to_vec()
}

fn contract_id(env: &Env, a: &Address) -> StdVec<u8> {
    let x = a.clone().to_xdr(env);
    let mut b = [0u8; 32];
    x.slice(x.len() - 32..).copy_into_slice(&mut b);
    b.to_vec()
}

struct Msg {
    nonce: u8,
    sender: [u8; 32],
    amount: u128,
    fee: u128,
    note: u32,
    dest_domain: u32,
    mint_recipient: StdVec<u8>,
    hook_recipient: StdVec<u8>,
    collateral_to: StdVec<u8>,
    src_domain: u32,
    /// The payout account at the end of the hook, if any.
    payout: Option<[u8; 32]>,
}

fn investor() -> [u8; 32] {
    let mut s = [0u8; 32];
    s[12..].copy_from_slice(&[0xAC; 20]);
    s
}

/// A burn of `amount` USDC (CCTP's 6 decimals) on Base for note `note`, addressed as it should be.
fn msg(w: &World, nonce: u8, amount: u128, note: u32, collateral_to: &Address) -> Msg {
    Msg {
        nonce,
        sender: investor(),
        amount,
        fee: 0,
        note,
        dest_domain: 27,
        mint_recipient: contract_id(&w.env, &w.forwarder.address),
        hook_recipient: strkey(&w.env, &w.notes.address),
        collateral_to: strkey(&w.env, collateral_to),
        src_domain: BASE,
        payout: None,
    }
}

fn encode(m: &Msg) -> StdVec<u8> {
    let word = |n: u128| {
        let mut b = [0u8; 32];
        b[16..].copy_from_slice(&n.to_be_bytes());
        b
    };
    let mut o = StdVec::new();
    o.extend(1u32.to_be_bytes()); // version
    o.extend(m.src_domain.to_be_bytes());
    o.extend(m.dest_domain.to_be_bytes());
    o.extend([m.nonce; 32]);
    o.extend([0x11; 32]); // sender: the source chain's token messenger
    o.extend([0x22; 32]); // recipient: ours
    o.extend(&m.mint_recipient); // destination caller: the forwarder
    o.extend(2000u32.to_be_bytes());
    o.extend(2000u32.to_be_bytes());
    assert_eq!(o.len(), 148);
    o.extend(1u32.to_be_bytes()); // body version
    o.extend([0x33; 32]); // burn token
    o.extend(&m.mint_recipient);
    o.extend(word(m.amount));
    o.extend(m.sender);
    o.extend(word(0)); // maximum fee
    o.extend(word(m.fee));
    o.extend(word(0)); // expiration
    o.extend([0u8; 28]);
    o.extend((m.hook_recipient.len() as u32).to_be_bytes());
    o.extend(&m.hook_recipient);
    o.extend(m.note.to_be_bytes());
    o.extend(&m.collateral_to);
    if let Some(p) = m.payout {
        o.extend(p);
    }
    o
}

fn sign(keys: &[&SigningKey], message: &[u8]) -> StdVec<u8> {
    let digest = Keccak256::digest(message);
    let mut o = StdVec::new();
    for k in keys {
        let (sig, rec) = k.sign_prehash_recoverable(&digest).unwrap();
        o.extend(sig.to_bytes());
        o.push(27 + rec.to_byte());
    }
    o
}

fn attested(w: &World, m: &Msg) -> (Bytes, Bytes) {
    let raw = encode(m);
    let att = sign(&[&w.keys[0], &w.keys[1]], &raw);
    (Bytes::from_slice(&w.env, &raw), Bytes::from_slice(&w.env, &att))
}

fn code(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

fn remote(w: &World) -> Holder {
    Holder::Remote(BASE, BytesN::from_array(&w.env, &investor()))
}

// ---- Tests ---------------------------------------------------------------------------------------------------

#[test]
fn a_burn_on_another_chain_buys_units_and_the_change_is_refundable() {
    let w = world();
    let id = issue(&w);
    let home = Address::generate(&w.env);
    let (message, attestation) = attested(&w, &msg(&w, 1, 25 * CCTP_USDC, id, &home));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 2);
    assert_eq!(w.usdc.balance(&w.notes.address), 25 * USDC);
    let p = w.notes.position(&id, &remote(&w));
    assert_eq!((p.units, p.collateral_to), (2, Some(home)));
    let n = w.notes.note(&id);
    assert_eq!((n.sold, n.proceeds), (2, 20 * USDC));
    let who = BytesN::from_array(&w.env, &investor());
    assert_eq!(w.notes.refundable(&BASE, &who), 5 * USDC);
    // Credited once.
    assert_eq!(w.notes.try_subscribe_cctp(&message, &attestation), Err(Ok(code(Error::AlreadyCredited))));
    // The change goes back to the same address on its chain.
    assert_eq!(w.notes.refund_remote(&BASE, &who), 5 * USDC);
    let sent = w.messenger.last().unwrap();
    assert_eq!((sent.amount, sent.domain, sent.recipient, sent.finality), (5 * USDC, BASE, who.clone(), 2000));
    assert_eq!(w.usdc.balance(&w.notes.address), 20 * USDC);
    assert_eq!(w.notes.try_refund_remote(&BASE, &who), Err(Ok(code(Error::NothingToClaim))));
}

#[test]
fn it_does_not_matter_who_delivers_the_message() {
    let w = world();
    let id = issue(&w);
    let home = Address::generate(&w.env);
    let (message, attestation) = attested(&w, &msg(&w, 1, 10 * CCTP_USDC, id, &home));
    // Someone calls Circle's forwarder directly: the USDC arrives here with no units recorded.
    w.forwarder.mint_and_forward(&message, &attestation);
    assert_eq!(w.usdc.balance(&w.notes.address), 10 * USDC);
    assert_eq!(w.notes.position(&id, &remote(&w)).units, 0);
    // The same attested message still credits the buyer, and is not minted twice.
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 1);
    assert_eq!(w.usdc.balance(&w.notes.address), 10 * USDC);
    assert_eq!(w.notes.position(&id, &remote(&w)).units, 1);
}

#[test]
fn only_messages_circle_attested_and_addressed_here_are_credited() {
    let w = world();
    let id = issue(&w);
    let home = Address::generate(&w.env);
    let good = msg(&w, 1, 10 * CCTP_USDC, id, &home);
    let raw = encode(&good);
    let b = |v: &[u8]| Bytes::from_slice(&w.env, v);
    let stranger = SigningKey::from_slice(&[3u8; 32]).unwrap();
    let bad_att = code(Error::BadAttestation);
    // One signature, a signer Circle has not enabled, signatures out of order, the same signer twice.
    for att in [
        sign(&[&w.keys[0]], &raw),
        sign(&[&w.keys[0], &stranger], &raw),
        sign(&[&stranger, &w.keys[1]], &raw),
        sign(&[&w.keys[1], &w.keys[0]], &raw),
        sign(&[&w.keys[0], &w.keys[0]], &raw),
    ] {
        assert_eq!(w.notes.try_subscribe_cctp(&b(&raw), &b(&att)), Err(Ok(bad_att)));
    }
    // A message changed after it was attested: 10 USDC made into 1,000.
    let att = sign(&[&w.keys[0], &w.keys[1]], &raw);
    let forged = encode(&Msg { amount: 1_000 * CCTP_USDC, ..msg(&w, 1, 0, id, &home) });
    assert_eq!(w.notes.try_subscribe_cctp(&b(&forged), &b(&att)), Err(Ok(bad_att)));

    // Properly attested, but not ours: minted to someone other than the forwarder, forwarded to another
    // contract, or meant for another network.
    let other = Address::generate(&w.env);
    let not_ours = code(Error::NotForUs);
    for m in [
        Msg { mint_recipient: [0x44; 32].to_vec(), ..msg(&w, 2, 10 * CCTP_USDC, id, &home) },
        Msg { hook_recipient: strkey(&w.env, &w.oracle.address), ..msg(&w, 3, 10 * CCTP_USDC, id, &home) },
        Msg { dest_domain: 5, ..msg(&w, 4, 10 * CCTP_USDC, id, &home) },
    ] {
        let (message, attestation) = attested(&w, &m);
        assert_eq!(w.notes.try_subscribe_cctp(&message, &attestation), Err(Ok(not_ours)));
    }
    let _ = other;
    assert_eq!(w.usdc.balance(&w.notes.address), 0);
    assert_eq!(w.notes.note(&id).sold, 0);
}

#[test]
fn a_mint_that_differs_from_the_message_credits_nothing() {
    let w = world();
    let id = issue(&w);
    w.forwarder.set_short(&1);
    let (message, attestation) = attested(&w, &msg(&w, 1, 10 * CCTP_USDC, id, &Address::generate(&w.env)));
    assert_eq!(w.notes.try_subscribe_cctp(&message, &attestation), Err(Ok(code(Error::MintMismatch))));
    assert_eq!(w.notes.note(&id).sold, 0);
}

#[test]
fn circles_fee_comes_out_of_what_buys_units() {
    let w = world();
    let id = issue(&w);
    let m = Msg { fee: CCTP_USDC / 2, ..msg(&w, 1, 20 * CCTP_USDC, id, &Address::generate(&w.env)) };
    let (message, attestation) = attested(&w, &m);
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 1, "19.5 USDC arrive: one unit");
    assert_eq!(w.notes.refundable(&BASE, &BytesN::from_array(&w.env, &investor())), 95 * USDC / 10);
}

#[test]
fn money_for_a_closed_or_full_book_or_an_unknown_note_is_all_refundable() {
    let w = world();
    let id = issue(&w);
    let home = Address::generate(&w.env);
    let who = BytesN::from_array(&w.env, &investor());
    // More than the cap: 5 units, the rest refundable.
    let (message, attestation) = attested(&w, &msg(&w, 1, 70 * CCTP_USDC, id, &home));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 5);
    assert_eq!(w.notes.refundable(&BASE, &who), 20 * USDC);
    // A note that does not exist.
    let (message, attestation) = attested(&w, &msg(&w, 2, 10 * CCTP_USDC, 99, &home));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 0);
    assert_eq!(w.notes.refundable(&BASE, &who), 30 * USDC);
    // After the book closed.
    w.env.ledger().set_timestamp(T0 + 600);
    let (message, attestation) = attested(&w, &msg(&w, 3, 10 * CCTP_USDC, id, &home));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 0);
    assert_eq!(w.notes.refundable(&BASE, &who), 40 * USDC);
    assert_eq!(w.notes.note(&id).sold, 5);
}

#[test]
fn payouts_are_burned_back_to_the_holders_address_on_their_chain() {
    let w = world();
    let id = issue(&w);
    let home = Address::generate(&w.env);
    let who = BytesN::from_array(&w.env, &investor());
    let (message, attestation) = attested(&w, &msg(&w, 1, 30 * CCTP_USDC, id, &home));
    w.notes.subscribe_cctp(&message, &attestation);
    w.env.ledger().set_timestamp(T0 + 600);
    w.oracle.set(&(T0 + 600), &PX);
    w.notes.fix_strike(&id);

    // Check 1: a coupon of 0.3333333 a unit, 0.9999999 for three units. CCTP carries 0.999999; the rest is kept.
    w.env.ledger().set_timestamp(T0 + 1200);
    w.oracle.set(&(T0 + 1200), &PX);
    w.notes.observe(&id);
    w.notes.fund(&id, &w.issuer);
    assert_eq!(w.notes.claimable(&id, &remote(&w)), (9_999_999, 0));
    assert_eq!(w.notes.claim_remote(&id, &BASE, &who), (9_999_990, 0));
    let sent = w.messenger.last().unwrap();
    assert_eq!((sent.amount, sent.domain, sent.recipient), (9_999_990, BASE, who.clone()));
    assert_eq!(w.notes.position(&id, &remote(&w)).carry, 9);
    assert_eq!(w.notes.try_claim_remote(&id, &BASE, &who), Err(Ok(code(Error::NothingToClaim))));

    // Maturity: principal and coupon, with the 0.0000009 carried from before.
    w.env.ledger().set_timestamp(T0 + 1800);
    w.oracle.set(&(T0 + 1800), &PX);
    w.notes.observe(&id);
    w.notes.fund(&id, &w.issuer);
    let owed = 3 * (10 * USDC + USDC / 3) + 9;
    assert_eq!(w.notes.claim_remote(&id, &BASE, &who), (owed - owed % 10, 0));
    assert_eq!(w.messenger.last().unwrap().amount, owed - owed % 10);
    assert_eq!(w.notes.note(&id).status, REDEEMED);
}

#[test]
fn circles_minimum_fee_is_passed_as_the_most_a_payout_may_cost() {
    let w = world();
    let id = issue(&w);
    let who = BytesN::from_array(&w.env, &investor());
    let (message, attestation) = attested(&w, &msg(&w, 1, 15 * CCTP_USDC, id, &Address::generate(&w.env)));
    w.notes.subscribe_cctp(&message, &attestation);
    w.messenger.set_fee(&1_230);
    w.notes.refund_remote(&BASE, &who);
    assert_eq!(w.messenger.last().unwrap().max_fee, 1_230);
}

#[test]
fn after_a_default_a_remote_holder_gets_collateral_on_stellar() {
    let w = world();
    let id = issue(&w);
    let home = Address::generate(&w.env);
    let who = BytesN::from_array(&w.env, &investor());
    let (message, attestation) = attested(&w, &msg(&w, 1, 20 * CCTP_USDC, id, &home));
    w.notes.subscribe_cctp(&message, &attestation);
    // A Stellar investor buys the other three units.
    let carol = Address::generate(&w.env);
    StellarAssetClient::new(&w.env, &w.usdc.address).mint(&carol, &(30 * USDC));
    w.notes.subscribe(&id, &carol, &3);
    w.env.ledger().set_timestamp(T0 + 600);
    w.oracle.set(&(T0 + 600), &PX);
    w.notes.fix_strike(&id);
    w.notes.take_proceeds(&id);
    w.env.ledger().set_timestamp(T0 + 1200);
    w.oracle.set(&(T0 + 1200), &PX);
    w.notes.observe(&id);
    w.env.ledger().set_timestamp(T0 + 1501);
    w.notes.default(&id);
    // 1,000 XLM among 5 units: 400 to the account the remote holder named, 600 to Carol.
    assert_eq!(w.notes.claim_remote(&id, &BASE, &who), (0, 400 * XLM));
    assert_eq!(w.xlm.balance(&home), 400 * XLM);
    assert_eq!(w.notes.claim(&id, &carol), (0, 600 * XLM));
    assert_eq!(w.notes.try_claim_remote(&id, &BASE, &who), Err(Ok(code(Error::NothingToClaim))));
}

#[test]
fn without_cctp_configured_remote_functions_are_refused() {
    let env = Env::default();
    let notes = NotesClient::new(&env, &env.register(Notes, (None::<CctpConfig>,)));
    let empty = Bytes::new(&env);
    assert_eq!(notes.try_subscribe_cctp(&empty, &empty), Err(Ok(code(Error::NoCctp))));
    assert_eq!(notes.cctp(), None);
}

// ---- Investors on Solana: paid to the USDC account they name ---------------------------------------------------

const SOLANA_DOMAIN: u32 = 5;
const ACCOUNT: [u8; 32] = [0x55; 32];

fn solana_key() -> ed25519_dalek::SigningKey {
    ed25519_dalek::SigningKey::from_bytes(&[5u8; 32])
}

/// A Solana wallet: an ed25519 public key, which is what CCTP puts as a Solana burn's message sender.
fn solana_wallet(w: &World) -> BytesN<32> {
    BytesN::from_array(&w.env, &solana_key().verifying_key().to_bytes())
}

fn solana_msg(w: &World, nonce: u8, amount: u128, note: u32, payout: Option<[u8; 32]>) -> Msg {
    Msg {
        sender: solana_key().verifying_key().to_bytes(),
        src_domain: SOLANA_DOMAIN,
        payout,
        ..msg(w, nonce, amount, note, &Address::generate(&w.env))
    }
}

/// What the wallet signs to name `account`, written out here independently of the contract.
fn payout_text(w: &World, account: &[u8; 32]) -> StdVec<u8> {
    let hex: std::string::String = account.iter().map(|b| std::format!("{:02x}", b)).collect();
    let me = std::string::String::from_utf8(strkey(&w.env, &w.notes.address)).unwrap();
    std::format!("StratosNotes payout account\ncontract: {}\naccount: {}", me, hex).into_bytes()
}

fn signed(w: &World, key: &ed25519_dalek::SigningKey, account: &[u8; 32]) -> BytesN<64> {
    use ed25519_dalek::Signer;
    BytesN::from_array(&w.env, &key.sign(&payout_text(w, account)).to_bytes())
}

#[test]
fn a_solana_burn_names_the_usdc_account_its_payouts_go_to() {
    let w = world();
    let id = issue(&w);
    let who = solana_wallet(&w);
    let (message, attestation) = attested(&w, &solana_msg(&w, 1, 25 * CCTP_USDC, id, Some(ACCOUNT)));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 2);
    let holder = Holder::Remote(SOLANA_DOMAIN, who.clone());
    assert_eq!(w.notes.position(&id, &holder).units, 2);
    let account = BytesN::from_array(&w.env, &ACCOUNT);
    assert_eq!(w.notes.payout_to(&SOLANA_DOMAIN, &who), Some(account.clone()));
    // The change goes to the account, not to the wallet.
    assert_eq!(w.notes.refund_remote(&SOLANA_DOMAIN, &who), 5 * USDC);
    let sent = w.messenger.last().unwrap();
    assert_eq!((sent.amount, sent.domain, sent.recipient), (5 * USDC, SOLANA_DOMAIN, account.clone()));

    // A coupon: burned for the same account.
    w.env.ledger().set_timestamp(T0 + 600);
    w.oracle.set(&(T0 + 600), &PX);
    w.notes.fix_strike(&id);
    w.env.ledger().set_timestamp(T0 + 1200);
    w.oracle.set(&(T0 + 1200), &PX);
    w.notes.observe(&id);
    w.notes.fund(&id, &w.issuer);
    let (cash, _) = w.notes.claim_remote(&id, &SOLANA_DOMAIN, &who);
    assert_eq!(cash, 2 * (USDC / 3) - 2 * (USDC / 3) % 10);
    let sent = w.messenger.last().unwrap();
    assert_eq!((sent.amount, sent.domain, sent.recipient), (cash, SOLANA_DOMAIN, account));
}

#[test]
fn a_solana_burn_without_an_account_buys_nothing_until_one_is_signed_for() {
    let w = world();
    let id = issue(&w);
    let who = solana_wallet(&w);
    // No account, or all zeros: no units; the USDC is held for the wallet.
    let (message, attestation) = attested(&w, &solana_msg(&w, 1, 20 * CCTP_USDC, id, None));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 0);
    let (message, attestation) = attested(&w, &solana_msg(&w, 2, 10 * CCTP_USDC, id, Some([0u8; 32])));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 0);
    assert_eq!(w.notes.refundable(&SOLANA_DOMAIN, &who), 30 * USDC);
    assert_eq!(w.notes.payout_to(&SOLANA_DOMAIN, &who), None);
    assert_eq!(w.notes.note(&id).sold, 0);
    // It cannot be sent anywhere yet.
    assert_eq!(w.notes.try_refund_remote(&SOLANA_DOMAIN, &who), Err(Ok(code(Error::NoPayoutAccount))));

    // Only the wallet's own signature names an account: not a stranger's, not one for another account.
    let account = BytesN::from_array(&w.env, &ACCOUNT);
    let stranger = ed25519_dalek::SigningKey::from_bytes(&[6u8; 32]);
    assert!(w.notes.try_set_payout(&who, &account, &signed(&w, &stranger, &ACCOUNT)).is_err());
    assert!(w.notes.try_set_payout(&who, &account, &signed(&w, &solana_key(), &[0x66; 32])).is_err());
    assert_eq!(w.notes.payout_to(&SOLANA_DOMAIN, &who), None);
    w.notes.set_payout(&who, &account, &signed(&w, &solana_key(), &ACCOUNT));
    assert_eq!(w.notes.payout_to(&SOLANA_DOMAIN, &who), Some(account.clone()));
    assert_eq!(w.notes.refund_remote(&SOLANA_DOMAIN, &who), 30 * USDC);
    assert_eq!(w.messenger.last().unwrap().recipient, account);

    // Once an account is known, a later burn that names none buys units.
    let (message, attestation) = attested(&w, &solana_msg(&w, 3, 10 * CCTP_USDC, id, None));
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 1);
}

#[test]
fn a_later_burn_or_signature_changes_the_account() {
    let w = world();
    let id = issue(&w);
    let who = solana_wallet(&w);
    let (message, attestation) = attested(&w, &solana_msg(&w, 1, 10 * CCTP_USDC, id, Some(ACCOUNT)));
    w.notes.subscribe_cctp(&message, &attestation);
    let (message, attestation) = attested(&w, &solana_msg(&w, 2, 10 * CCTP_USDC, id, Some([0x77; 32])));
    w.notes.subscribe_cctp(&message, &attestation);
    assert_eq!(w.notes.payout_to(&SOLANA_DOMAIN, &who), Some(BytesN::from_array(&w.env, &[0x77; 32])));
    w.notes.set_payout(&who, &BytesN::from_array(&w.env, &ACCOUNT), &signed(&w, &solana_key(), &ACCOUNT));
    assert_eq!(w.notes.payout_to(&SOLANA_DOMAIN, &who), Some(BytesN::from_array(&w.env, &ACCOUNT)));
    assert_eq!(w.notes.position(&id, &Holder::Remote(SOLANA_DOMAIN, who)).units, 2);
}

#[test]
fn hooks_from_other_chains_are_paid_to_the_sender_with_or_without_an_account() {
    let w = world();
    let id = issue(&w);
    let who = BytesN::from_array(&w.env, &investor());
    // A Base hook that carries an account anyway: units credited, payouts still go to the Base address.
    let m = Msg { payout: Some(ACCOUNT), ..msg(&w, 1, 15 * CCTP_USDC, id, &Address::generate(&w.env)) };
    let (message, attestation) = attested(&w, &m);
    assert_eq!(w.notes.subscribe_cctp(&message, &attestation), 1);
    assert_eq!(w.notes.payout_to(&BASE, &who), None);
    w.notes.refund_remote(&BASE, &who);
    assert_eq!(w.messenger.last().unwrap().recipient, who);
}

#[test]
fn a_hook_of_any_other_length_is_refused() {
    let w = world();
    let id = issue(&w);
    let mut raw = encode(&solana_msg(&w, 1, 10 * CCTP_USDC, id, Some(ACCOUNT)));
    raw.truncate(raw.len() - 16);
    let att = sign(&[&w.keys[0], &w.keys[1]], &raw);
    let b = |v: &[u8]| Bytes::from_slice(&w.env, v);
    assert_eq!(w.notes.try_subscribe_cctp(&b(&raw), &b(&att)), Err(Ok(code(Error::BadMessage))));
}

#[test]
fn a_remote_holder_gets_delivered_tokens_on_stellar() {
    let w = world();
    let token = w.env.register_stellar_asset_contract_v2(Address::generate(&w.env)).address();
    StellarAssetClient::new(&w.env, &token).mint(&w.issuer, &(1_000 * XLM));
    let id = w.notes.issue(&Terms {
        issuer: w.issuer.clone(),
        cash: w.usdc.address.clone(),
        collateral: w.xlm.address.clone(),
        collateral_amount: 1_000 * XLM,
        oracle: w.oracle.address.clone(),
        underlying: symbol_short!("aaa"),
        unit_price: 10 * USDC,
        cap: 5,
        strike_at: T0 + 600,
        observations: vec![&w.env, T0 + 1200],
        coupon: 0,
        coupon_barrier_bps: 7_000,
        autocall_bps: 20_000,
        barrier_bps: 6_000,
        grace: 300,
        collateral_oracle: w.xlm_oracle.address.clone(),
        collateral_asset: symbol_short!("XLM"),
        haircut_bps: 8_000,
        initial_bps: 15_000,
        maintenance_bps: 12_000,
        stall_after: 3_600,
        delivery: Some(token.clone()),
    });
    let home = Address::generate(&w.env);
    let who = BytesN::from_array(&w.env, &investor());
    let (message, attestation) = attested(&w, &msg(&w, 1, 20 * CCTP_USDC, id, &home));
    w.notes.subscribe_cctp(&message, &attestation);
    w.notes.deposit_reserve(&id, &w.issuer, &(20 * XLM));
    w.env.ledger().set_timestamp(T0 + 600);
    w.oracle.set(&(T0 + 600), &PX);
    w.notes.fix_strike(&id);
    w.env.ledger().set_timestamp(T0 + 1200);
    w.oracle.set(&(T0 + 1200), &(PX / 2));
    w.notes.observe(&id);
    w.notes.fund(&id, &w.issuer);
    // Two units, 10 tokens each, to the Stellar account the hook named; no cash to burn.
    assert_eq!(w.notes.claim_remote(&id, &BASE, &who), (0, 0));
    assert_eq!(TokenClient::new(&w.env, &token).balance(&home), 20 * XLM);
    assert_eq!(w.notes.try_claim_remote(&id, &BASE, &who), Err(Ok(code(Error::NothingToClaim))));
}
