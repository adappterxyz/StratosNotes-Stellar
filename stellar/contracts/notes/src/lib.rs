//! notes.markets on Stellar: an autocallable note, issued, subscribed, checked and paid on Soroban.
//!
//! One contract holds every note. A note has an issuer, a cash token it is bought and paid in (USDC), a collateral
//! token the issuer locks for its holders, and an underlying whose price an oracle on Stellar publishes (Reflector).
//!
//! - `issue` locks the collateral and opens the book until the strike time.
//! - `subscribe` pays the price of whole units into the contract.
//! - `fix_strike` reads the underlying's price at the strike time. From then on the issuer may take the proceeds.
//! - `observe` reads the price at each check and works out what the note owes per unit: a coupon when the price is
//!   at or above the coupon barrier, the principal as well when it is at or above the early-call level, and at the
//!   last check the principal, cut in proportion when the price ends below the protection barrier.
//! - `fund` pays what a check found due, from the issuer's unclaimed proceeds first. Holders `claim` their share.
//! - A payment not funded within the grace period lets anyone call `default`: the collateral and any unclaimed
//!   proceeds then belong to the holders, unit for unit.
//!
//! The collateral is valued as the engine values it on the other notes.markets chains: its oracle price, less a
//! haircut, against the principal the note owes. It must cover `initial_bps` of the principal at issue (for the
//! whole cap) and whenever the issuer takes some back; under `maintenance_bps` anyone can open a margin call
//! (`margin_call`). The issuer, or anyone, adds collateral with `top_up`; a call still uncovered when its grace
//! period ends lets anyone declare the default.
//!
//! If the oracle stops publishing, a check cannot run. Once a check has waited `stall_after` seconds past its time
//! without a price, anyone can `unwind` the note: the issuer owes the principal within the grace period, and the
//! note is redeemed when it pays or defaults when it does not. A strike that cannot be fixed for as long cancels
//! the note instead: every holder gets their money back and the issuer the collateral.
//!
//! Investors on other chains reach a note through Circle's CCTP (module `cctp`): `subscribe_cctp` takes the
//! attested message of a USDC burn on their chain, has Circle's forwarder mint the USDC here, and gives the units
//! to the address that burned, keyed by its chain. `claim_remote` burns what the note pays that holder back to the
//! same address on its chain. Collateral never crosses: a remote holder names a Stellar account for it when
//! subscribing.
//!
//! A holder on Solana (CCTP domain 5) is paid to a USDC token account, since CCTP mints there to a token account
//! and not to a wallet, and a token account cannot be derived from the wallet here. The investor names it in the
//! hook of the burn they sign; until one is known the holder's USDC buys nothing and stays held for them.
//!
//! Physical settlement (`terms.delivery`): below the protection barrier at maturity a holder gets the underlying's
//! token instead of the cut principal: `unit_price / strike` of it per unit, the amount the principal bought at the
//! starting price (worth `unit_price x final / strike`, what the cash note would pay). The issuer, or anyone, deposits
//! it ahead in a delivery reserve (`deposit_reserve`); the final payment counts as funded only with the cash due AND
//! the tokens due, so a short reserve is made up by the payer at `fund` or the note defaults as for missed cash.
//! What is left of the reserve goes back to the issuer when the note ends; after a default it is the holders', unit
//! for unit, like the collateral. Coupons and redemptions at or above the barrier stay in cash. Holders on other
//! chains get the tokens at the Stellar account their hook named (the one for collateral).
//!
//! Nobody has special rights: there is no owner, no upgrade and no pause. The check functions are open to anyone,
//! so a note does not depend on its issuer or on notes.markets to move forward.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Bytes, BytesN, Env, Symbol, Vec,
};

pub mod cctp;

/// The oracle's price type and the two reads the contract uses (Reflector's interface, SEP-40).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    /// The price recorded for the period that contains `timestamp`, if the oracle still keeps it.
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

pub const BPS: i128 = 10_000;
/// The oldest latest price a check accepts when the oracle no longer keeps the scheduled one, seconds.
pub const MAX_PRICE_AGE: u64 = 900;
pub const MAX_OBSERVATIONS: u32 = 60;
/// Storage is kept alive for about 60 days from each write (ledgers of ~5 s), renewed when under about 30.
const TTL_EXTEND_TO: u32 = 1_036_800;
const TTL_THRESHOLD: u32 = 518_400;

pub const OPEN: u32 = 0;
pub const LIVE: u32 = 1;
pub const REDEEMED: u32 = 2;
pub const DEFAULTED: u32 = 3;
/// Nothing was sold by the strike time: the collateral went back to the issuer.
pub const CANCELLED: u32 = 4;
/// The oracle stopped: the issuer owes the principal by `due_by` (`unwind`).
pub const UNWINDING: u32 = 5;

/// Why a note defaulted.
pub const MISSED_PAYMENT: u32 = 1;
pub const MARGIN_CALL: u32 = 2;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub issuer: Address,
    /// The token units are bought and paid in.
    pub cash: Address,
    /// The token locked for holders, and how much of it.
    pub collateral: Address,
    pub collateral_amount: i128,
    pub oracle: Address,
    pub underlying: Symbol,
    /// Cash for one unit: its price, and the principal it pays back.
    pub unit_price: i128,
    /// The most units sold.
    pub cap: u64,
    /// The book closes and the starting price is fixed (unix seconds).
    pub strike_at: u64,
    /// The checks, in order. The last one is the maturity.
    pub observations: Vec<u64>,
    /// Cash per unit a check pays when the price is at or above `coupon_barrier_bps` of the starting price.
    pub coupon: i128,
    pub coupon_barrier_bps: u32,
    /// A check before the last at or above this level redeems the note early.
    pub autocall_bps: u32,
    /// At maturity: at or above this level the principal is paid in full, below it in proportion to the price.
    pub barrier_bps: u32,
    /// Seconds the issuer has to fund a payment after its check, or to cover a margin call.
    pub grace: u64,
    /// The oracle that prices the collateral, and the collateral's symbol there (Reflector: `XLM`).
    pub collateral_oracle: Address,
    pub collateral_asset: Symbol,
    /// The share of the collateral's price it counts for (8000: 80%).
    pub haircut_bps: u32,
    /// Coverage, after the haircut, as a share of the principal: required at issue and to take collateral back
    /// (`initial_bps`), and below which a margin call can open (`maintenance_bps`).
    pub initial_bps: u32,
    pub maintenance_bps: u32,
    /// Seconds a check may wait for its price before anyone can unwind the note.
    pub stall_after: u64,
    /// Physical settlement: the underlying's token on Stellar, delivered below the protection barrier at maturity.
    /// None: the note settles in cash.
    pub delivery: Option<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Note {
    pub terms: Terms,
    pub status: u32,
    pub sold: u64,
    /// The starting price and the oracle time it was read for (0 until fixed).
    pub strike: i128,
    pub strike_time: u64,
    /// The next check to run: an index into `terms.observations`.
    pub next: u32,
    /// A check found this much due per unit, not funded yet (`due_final`: it redeems the note).
    pub due_per_unit: i128,
    pub due_final: bool,
    pub due_by: u64,
    /// Whether a payment is waiting for its funding, even one of zero that still has to close the note.
    pub pending: bool,
    /// Cash paid per unit so far.
    pub paid_per_unit: i128,
    /// Subscription money the issuer has not taken.
    pub proceeds: i128,
    /// The last price a check read, and its oracle time.
    pub last_price: i128,
    pub last_price_time: u64,
    /// An open margin call must be covered by this time (0: none open).
    pub call_by: u64,
    /// Delivery tokens per unit the pending payment owes (physical settlement below the barrier at maturity).
    pub deliver_due: i128,
    /// Delivery tokens per unit paid out: delivered at maturity, or the reserve's share after a default.
    pub delivered_per_unit: i128,
    /// Delivery tokens deposited and not yet delivered.
    pub reserve: i128,
}

/// The collateral against the principal, in cash: what it counts for after the haircut, and what the two
/// coverage levels require now (for the units sold; before the strike, the initial level is for the whole cap).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Coverage {
    pub value: i128,
    pub initial: i128,
    pub maintenance: i128,
    /// The collateral's price and its oracle time.
    pub price: i128,
    pub price_time: u64,
    pub call_by: u64,
}

/// Who holds units: an address on Stellar, or an address on another chain, by its CCTP domain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Holder {
    Stellar(Address),
    Remote(u32, BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub units: u64,
    /// `paid_per_unit` when the holder last claimed.
    pub seen: i128,
    pub collateral_claimed: bool,
    /// Cash owed from earlier claims that could not be paid out (below what CCTP carries).
    pub carry: i128,
    /// A remote holder's Stellar account for collateral and delivered tokens (the last one they named).
    pub collateral_to: Option<Address>,
    /// Whether the holder took their delivered tokens.
    pub delivery_claimed: bool,
}

/// Circle's CCTP contracts on this network, and the USDC they move. Set once, at deployment.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CctpConfig {
    pub usdc: Address,
    pub forwarder: Address,
    pub transmitter: Address,
    pub messenger: Address,
    /// This network's CCTP domain (Stellar: 27).
    pub domain: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Count,
    Note(u32),
    Position(u32, Holder),
    Cctp,
    /// A CCTP message already credited, by its nonce.
    Credited(BytesN<32>),
    /// USDC that arrived for a remote address and bought nothing (book closed or full, or the change of a unit).
    Refund(u32, BytesN<32>),
    /// Where a remote holder is paid on their chain, when that is not their address (Solana: a token account).
    Payout(u32, BytesN<32>),
}

/// CCTP's domain for Solana, whose holders are paid to a token account they name.
pub const SOLANA: u32 = 5;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    BadTerms = 1,
    NoSuchNote = 2,
    NotOpen = 3,
    OverCap = 4,
    TooEarly = 5,
    WrongStatus = 6,
    PaymentPending = 7,
    NothingPending = 8,
    NoPrice = 9,
    StalePrice = 10,
    NotLate = 11,
    NothingToClaim = 12,
    BadAmount = 13,
    NoCctp = 14,
    BadMessage = 15,
    BadAttestation = 16,
    NotForUs = 17,
    AlreadyCredited = 18,
    MintMismatch = 19,
    /// The collateral covers what is asked: no margin call, or no default for one.
    Covered = 20,
    /// The collateral would not cover the initial level.
    Undercovered = 21,
    /// A margin call is open.
    CallOpen = 22,
    /// The check is not overdue, or its price is there: run `observe`.
    NotStalled = 23,
    /// A Solana holder has not named the USDC account to pay: see `set_payout`.
    NoPayoutAccount = 24,
    /// The note settles in cash: it has no delivery reserve.
    CashSettled = 25,
}

#[contractevent(topics = ["issued"], data_format = "map")]
pub struct Issued {
    #[topic]
    pub id: u32,
    pub issuer: Address,
    pub underlying: Symbol,
    pub cap: u64,
    pub strike_at: u64,
}

#[contractevent(topics = ["subscribed"], data_format = "map")]
pub struct Subscribed {
    #[topic]
    pub id: u32,
    pub holder: Address,
    pub units: u64,
    pub paid: i128,
}

/// A price the note was fixed on: `check` 0 is the strike, 1.. the checks. `price_time` is the oracle's own time
/// for that price, so anyone can read the same record back from the oracle.
#[contractevent(topics = ["fixed"], data_format = "map")]
pub struct Fixed {
    #[topic]
    pub id: u32,
    pub check: u32,
    pub price: i128,
    pub price_time: u64,
    pub due_per_unit: i128,
    pub redeems: bool,
}

#[contractevent(topics = ["funded"], data_format = "map")]
pub struct Funded {
    #[topic]
    pub id: u32,
    pub from_proceeds: i128,
    pub from_payer: i128,
    pub status: u32,
    /// Delivery tokens paid out (physical settlement): from the reserve, and from the payer.
    pub delivered_from_reserve: i128,
    pub delivered_from_payer: i128,
}

/// Delivery tokens added to a note's reserve, and the reserve now.
#[contractevent(topics = ["reserve"], data_format = "map")]
pub struct ReserveAdded {
    #[topic]
    pub id: u32,
    pub from: Address,
    pub amount: i128,
    pub held: i128,
}

#[contractevent(topics = ["defaulted"], data_format = "map")]
pub struct Defaulted {
    #[topic]
    pub id: u32,
    pub owed_per_unit: i128,
    pub collateral: i128,
    /// MISSED_PAYMENT or MARGIN_CALL.
    pub reason: u32,
}

#[contractevent(topics = ["margin_call"], data_format = "map")]
pub struct MarginCalled {
    #[topic]
    pub id: u32,
    pub value: i128,
    pub required: i128,
    pub call_by: u64,
}

#[contractevent(topics = ["margin_cured"], data_format = "map")]
pub struct MarginCured {
    #[topic]
    pub id: u32,
    pub value: i128,
    pub required: i128,
}

#[contractevent(topics = ["collateral"], data_format = "map")]
pub struct CollateralMoved {
    #[topic]
    pub id: u32,
    /// Added (positive) or taken back by the issuer (negative), and the amount now locked.
    pub change: i128,
    pub locked: i128,
}

#[contractevent(topics = ["unwound"], data_format = "map")]
pub struct Unwound {
    #[topic]
    pub id: u32,
    /// The check that found no price.
    pub check: u32,
    pub due_per_unit: i128,
    pub due_by: u64,
}

#[contractevent(topics = ["claimed"], data_format = "map")]
pub struct Claimed {
    #[topic]
    pub id: u32,
    pub holder: Address,
    pub cash: i128,
    pub collateral: i128,
    pub delivered: i128,
}

/// Units bought from another chain: `from` burned `received` USDC on `domain` (CCTP message `nonce`).
#[contractevent(topics = ["subscribed_remote"], data_format = "map")]
pub struct SubscribedRemote {
    #[topic]
    pub id: u32,
    pub domain: u32,
    pub from: BytesN<32>,
    pub nonce: BytesN<32>,
    pub received: i128,
    pub units: u64,
    pub refundable: i128,
}

/// Paid to a remote holder: `cash` burned through CCTP for their address, `collateral` to their Stellar account.
#[contractevent(topics = ["claimed_remote"], data_format = "map")]
pub struct ClaimedRemote {
    #[topic]
    pub id: u32,
    pub domain: u32,
    pub holder: BytesN<32>,
    pub cash: i128,
    pub collateral: i128,
    pub delivered: i128,
}

/// A Solana holder's USDC account for payouts, named in a burn or by a signed message.
#[contractevent(topics = ["payout_account"], data_format = "map")]
pub struct PayoutAccount {
    pub domain: u32,
    pub holder: BytesN<32>,
    pub account: BytesN<32>,
}

#[contractevent(topics = ["refunded_remote"], data_format = "map")]
pub struct RefundedRemote {
    pub domain: u32,
    pub holder: BytesN<32>,
    pub amount: i128,
}

#[contractevent(topics = ["proceeds"], data_format = "map")]
pub struct ProceedsTaken {
    #[topic]
    pub id: u32,
    pub amount: i128,
}

#[contract]
pub struct Notes;

fn load(env: &Env, id: u32) -> Note {
    match env.storage().persistent().get::<_, Note>(&DataKey::Note(id)) {
        Some(n) => n,
        None => panic_with_error!(env, Error::NoSuchNote),
    }
}

fn save(env: &Env, id: u32, note: &Note) {
    let key = DataKey::Note(id);
    env.storage().persistent().set(&key, note);
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn position(env: &Env, id: u32, holder: &Holder) -> Position {
    env.storage().persistent().get(&DataKey::Position(id, holder.clone())).unwrap_or(Position {
        units: 0,
        seen: 0,
        collateral_claimed: false,
        carry: 0,
        collateral_to: None,
        delivery_claimed: false,
    })
}

fn save_position(env: &Env, id: u32, holder: &Holder, p: &Position) {
    let key = DataKey::Position(id, holder.clone());
    env.storage().persistent().set(&key, p);
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// The underlying's price for the check scheduled at `at`: the one the oracle recorded for that time, or, when it
/// no longer keeps it, its latest price if that is from `at` or later and no older than MAX_PRICE_AGE.
fn price_at(env: &Env, terms: &Terms, at: u64) -> PriceData {
    match read_price_at(env, terms, at) {
        Ok(p) => p,
        Err(e) => panic_with_error!(env, e),
    }
}

fn read_price_at(env: &Env, terms: &Terms, at: u64) -> Result<PriceData, Error> {
    let oracle = OracleClient::new(env, &terms.oracle);
    let asset = Asset::Other(terms.underlying.clone());
    let now = env.ledger().timestamp();
    let p = match oracle.price(&asset, &at) {
        Some(p) => p,
        None => match oracle.lastprice(&asset) {
            Some(p) if p.timestamp >= at && now.saturating_sub(p.timestamp) <= MAX_PRICE_AGE => p,
            Some(_) => return Err(Error::StalePrice),
            None => return Err(Error::NoPrice),
        },
    };
    if p.price <= 0 {
        return Err(Error::NoPrice);
    }
    Ok(p)
}

/// The collateral's latest price, if it is no older than MAX_PRICE_AGE.
fn collateral_price(env: &Env, terms: &Terms) -> Result<PriceData, Error> {
    let oracle = OracleClient::new(env, &terms.collateral_oracle);
    match oracle.lastprice(&Asset::Other(terms.collateral_asset.clone())) {
        Some(p) if p.price > 0 && env.ledger().timestamp().saturating_sub(p.timestamp) <= MAX_PRICE_AGE => Ok(p),
        Some(_) => Err(Error::StalePrice),
        None => Err(Error::NoPrice),
    }
}

fn pow10(n: u32) -> i128 {
    10i128.pow(n)
}

/// What `amount` of collateral counts for in cash at `price`, after the haircut.
fn collateral_value(env: &Env, terms: &Terms, amount: i128, price: i128) -> i128 {
    let price_decimals = OracleClient::new(env, &terms.collateral_oracle).decimals();
    let cash_decimals = token::Client::new(env, &terms.cash).decimals();
    let coll_decimals = token::Client::new(env, &terms.collateral).decimals();
    amount * price / pow10(price_decimals) * pow10(cash_decimals) / pow10(coll_decimals) * terms.haircut_bps as i128
        / BPS
}

/// The principal coverage is measured against: the units sold, or the whole cap before the strike for the
/// initial level.
fn principal(note: &Note, whole_cap: bool) -> i128 {
    let units = if whole_cap { note.terms.cap } else { note.sold };
    note.terms.unit_price * units as i128
}

fn coverage_of(env: &Env, note: &Note) -> Result<Coverage, Error> {
    let p = collateral_price(env, &note.terms)?;
    let base = principal(note, false);
    Ok(Coverage {
        value: collateral_value(env, &note.terms, note.terms.collateral_amount, p.price),
        initial: principal(note, note.status == OPEN) * note.terms.initial_bps as i128 / BPS,
        maintenance: base * note.terms.maintenance_bps as i128 / BPS,
        price: p.price,
        price_time: p.timestamp,
        call_by: note.call_by,
    })
}

/// Open a margin call when the collateral is under the maintenance level (if its price can be read).
fn call_if_short(env: &Env, id: u32, note: &mut Note) {
    if note.call_by != 0 || note.status != LIVE {
        return;
    }
    if let Ok(c) = coverage_of(env, note) {
        if c.value < c.maintenance {
            note.call_by = env.ledger().timestamp() + note.terms.grace;
            MarginCalled { id, value: c.value, required: c.maintenance, call_by: note.call_by }.publish(env);
        }
    }
}

/// The holders take the note over: the collateral and the proceeds the issuer left are theirs.
fn declare_default(env: &Env, id: u32, note: &mut Note, reason: u32) {
    let owed_per_unit = note.due_per_unit;
    let per_unit = note.proceeds / note.sold as i128;
    note.paid_per_unit += per_unit;
    note.proceeds -= per_unit * note.sold as i128;
    // The delivery reserve is the holders' too, unit for unit (what does not divide stays in the contract).
    let reserve_per_unit = note.reserve / note.sold as i128;
    note.delivered_per_unit += reserve_per_unit;
    note.reserve -= reserve_per_unit * note.sold as i128;
    note.deliver_due = 0;
    note.pending = false;
    note.due_per_unit = 0;
    note.call_by = 0;
    note.status = DEFAULTED;
    save(env, id, note);
    Defaulted { id, owed_per_unit, collateral: note.terms.collateral_amount, reason }.publish(env);
}

/// What a holder of `units` can claim now: cash, and collateral after a default.
fn owed(note: &Note, p: &Position) -> (i128, i128) {
    let cash = (note.paid_per_unit - p.seen) * p.units as i128 + p.carry;
    let collateral = if note.status == DEFAULTED && !p.collateral_claimed && note.sold > 0 {
        note.terms.collateral_amount * p.units as i128 / note.sold as i128
    } else {
        0
    };
    (cash, collateral)
}

/// Delivery tokens a holder can claim now.
fn deliverable_to(note: &Note, p: &Position) -> i128 {
    if p.delivery_claimed {
        0
    } else {
        note.delivered_per_unit * p.units as i128
    }
}

/// Whether `token` is the underlying's own token on Stellar: the same asset code (a classic asset's contract
/// answers `symbol()` with its code), XLM's native contract for XLM, or Circle's stablecoin for its currency
/// (EURC for EUR).
fn delivers_underlying(env: &Env, token: &Address, underlying: &Symbol) -> bool {
    let code = token::Client::new(env, token).symbol();
    let n = code.len() as usize;
    if n == 0 || n > 12 {
        return false;
    }
    let mut buf = [0u8; 12];
    code.copy_into_slice(&mut buf[..n]);
    let sym = |bytes: &[u8]| match core::str::from_utf8(bytes) {
        Ok(s) if s.bytes().all(|c| c.is_ascii_alphanumeric()) => Some(Symbol::new(env, s)),
        _ => None,
    };
    if &buf[..n] == b"native" {
        return *underlying == Symbol::new(env, "XLM");
    }
    sym(&buf[..n]).as_ref() == Some(underlying)
        || (n > 1 && buf[n - 1] == b'C' && sym(&buf[..n - 1]).as_ref() == Some(underlying))
}

/// Delivery tokens per unit for physical settlement: what `unit_price` bought at the starting price,
/// unit_price / strike, in the delivery token's units (rounded down).
fn delivery_per_unit(env: &Env, terms: &Terms, delivery: &Address, strike: i128) -> i128 {
    let od = OracleClient::new(env, &terms.oracle).decimals();
    let cd = token::Client::new(env, &terms.cash).decimals();
    let td = token::Client::new(env, delivery).decimals();
    terms.unit_price * pow10(od) * pow10(td) / pow10(cd) / strike
}

/// Return what is left of the delivery reserve to the issuer (the note ended without a default).
fn return_reserve(env: &Env, note: &mut Note) {
    if let Some(d) = &note.terms.delivery {
        if note.reserve > 0 {
            token::Client::new(env, d).transfer(&env.current_contract_address(), &note.terms.issuer, &note.reserve);
            note.reserve = 0;
        }
    }
}

/// Add `units` to a holder's position. Units are only sold before the strike, so before the note has paid anything.
fn add_units(env: &Env, id: u32, note: &mut Note, holder: &Holder, units: u64, collateral_to: Option<Address>) {
    let mut p = position(env, id, holder);
    p.units += units;
    if collateral_to.is_some() {
        p.collateral_to = collateral_to;
    }
    save_position(env, id, holder, &p);
    note.sold += units;
    note.proceeds += note.terms.unit_price * units as i128;
}

fn payout_account(env: &Env, domain: u32, holder: &BytesN<32>) -> Option<BytesN<32>> {
    env.storage().persistent().get(&DataKey::Payout(domain, holder.clone()))
}

fn set_payout_account(env: &Env, domain: u32, holder: &BytesN<32>, account: &BytesN<32>) {
    let key = DataKey::Payout(domain, holder.clone());
    env.storage().persistent().set(&key, account);
    env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    PayoutAccount { domain, holder: holder.clone(), account: account.clone() }.publish(env);
}

/// The mint recipient for a payout: the holder's own address, or on Solana the USDC account they named.
fn mint_recipient(env: &Env, domain: u32, holder: &BytesN<32>) -> BytesN<32> {
    if domain != SOLANA {
        return holder.clone();
    }
    match payout_account(env, domain, holder) {
        Some(a) => a,
        None => panic_with_error!(env, Error::NoPayoutAccount),
    }
}

/// What a Solana holder signs to name their payout account: readable text, so a wallet shows what it signs.
pub fn payout_message(env: &Env, account: &BytesN<32>) -> Bytes {
    let mut m = Bytes::from_slice(env, b"StratosNotes payout account\ncontract: ");
    let mut me = [0u8; 56];
    env.current_contract_address().to_string().copy_into_slice(&mut me);
    m.extend_from_slice(&me);
    m.extend_from_slice(b"\naccount: ");
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = [0u8; 64];
    for (i, b) in account.to_array().iter().enumerate() {
        hex[2 * i] = HEX[(b >> 4) as usize];
        hex[2 * i + 1] = HEX[(b & 15) as usize];
    }
    m.extend_from_slice(&hex);
    m
}

fn cctp_config(env: &Env) -> CctpConfig {
    match env.storage().instance().get::<_, CctpConfig>(&DataKey::Cctp) {
        Some(c) => c,
        None => panic_with_error!(env, Error::NoCctp),
    }
}

#[contractimpl]
impl Notes {
    /// `cctp`: Circle's contracts on this network, or none to run without investors from other chains.
    pub fn __constructor(env: Env, cctp: Option<CctpConfig>) {
        if let Some(c) = cctp {
            env.storage().instance().set(&DataKey::Cctp, &c);
        }
    }

    /// Issue a note: lock the collateral (the issuer signs) and open the book. Returns the note's number.
    pub fn issue(env: Env, terms: Terms) -> u32 {
        terms.issuer.require_auth();
        let now = env.ledger().timestamp();
        let n = terms.observations.len();
        let mut ok = terms.unit_price > 0
            && terms.cap > 0
            && terms.collateral_amount > 0
            && terms.coupon >= 0
            && terms.strike_at > now
            && n > 0
            && n <= MAX_OBSERVATIONS
            && terms.grace > 0
            && terms.barrier_bps as i128 <= BPS
            && terms.coupon_barrier_bps as i128 <= 10 * BPS
            && terms.autocall_bps as i128 <= 10 * BPS
            && terms.cash != terms.collateral
            && terms.haircut_bps > 0
            && terms.haircut_bps as i128 <= BPS
            && terms.maintenance_bps > 0
            && terms.initial_bps >= terms.maintenance_bps
            && terms.stall_after > 0;
        let mut before = terms.strike_at;
        for t in terms.observations.iter() {
            ok = ok && t > before;
            before = t;
        }
        if let Some(d) = &terms.delivery {
            ok = ok && *d != terms.cash && delivers_underlying(&env, d, &terms.underlying);
        }
        if !ok {
            panic_with_error!(&env, Error::BadTerms);
        }
        // The collateral must cover the initial level for every unit the note may sell.
        let p = match collateral_price(&env, &terms) {
            Ok(p) => p,
            Err(e) => panic_with_error!(&env, e),
        };
        let required = terms.unit_price * terms.cap as i128 * terms.initial_bps as i128 / BPS;
        if collateral_value(&env, &terms, terms.collateral_amount, p.price) < required {
            panic_with_error!(&env, Error::Undercovered);
        }
        token::Client::new(&env, &terms.collateral).transfer(
            &terms.issuer,
            &env.current_contract_address(),
            &terms.collateral_amount,
        );
        let id: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0) + 1;
        env.storage().instance().set(&DataKey::Count, &id);
        Issued {
            id,
            issuer: terms.issuer.clone(),
            underlying: terms.underlying.clone(),
            cap: terms.cap,
            strike_at: terms.strike_at,
        }
        .publish(&env);
        let note = Note {
            terms,
            status: OPEN,
            sold: 0,
            strike: 0,
            strike_time: 0,
            next: 0,
            due_per_unit: 0,
            due_final: false,
            due_by: 0,
            pending: false,
            paid_per_unit: 0,
            proceeds: 0,
            last_price: 0,
            last_price_time: 0,
            call_by: 0,
            deliver_due: 0,
            delivered_per_unit: 0,
            reserve: 0,
        };
        save(&env, id, &note);
        id
    }

    /// Buy `units` of note `id` (the holder signs and pays units x the unit price) while its book is open.
    pub fn subscribe(env: Env, id: u32, holder: Address, units: u64) {
        holder.require_auth();
        let mut note = load(&env, id);
        if note.status != OPEN || env.ledger().timestamp() >= note.terms.strike_at {
            panic_with_error!(&env, Error::NotOpen);
        }
        if units == 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        if note.sold + units > note.terms.cap {
            panic_with_error!(&env, Error::OverCap);
        }
        let paid = note.terms.unit_price * units as i128;
        token::Client::new(&env, &note.terms.cash).transfer(&holder, &env.current_contract_address(), &paid);
        add_units(&env, id, &mut note, &Holder::Stellar(holder.clone()), units, None);
        save(&env, id, &note);
        Subscribed { id, holder, units, paid }.publish(&env);
    }

    /// Anyone, from the strike time: fix the starting price. A note nobody bought is cancelled and its collateral
    /// returned.
    pub fn fix_strike(env: Env, id: u32) {
        let mut note = load(&env, id);
        if note.status != OPEN {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if env.ledger().timestamp() < note.terms.strike_at {
            panic_with_error!(&env, Error::TooEarly);
        }
        if note.sold == 0 {
            note.status = CANCELLED;
            token::Client::new(&env, &note.terms.collateral).transfer(
                &env.current_contract_address(),
                &note.terms.issuer,
                &note.terms.collateral_amount,
            );
            return_reserve(&env, &mut note);
            save(&env, id, &note);
            return;
        }
        let p = price_at(&env, &note.terms, note.terms.strike_at);
        note.strike = p.price;
        note.strike_time = p.timestamp;
        note.last_price = p.price;
        note.last_price_time = p.timestamp;
        note.status = LIVE;
        Fixed { id, check: 0, price: p.price, price_time: p.timestamp, due_per_unit: 0, redeems: false }.publish(&env);
        call_if_short(&env, id, &mut note);
        save(&env, id, &note);
    }

    /// Anyone, from a check's time: read the price and record what the note owes per unit. A check that owes
    /// nothing and does not end the note is complete at once; otherwise the payment waits for `fund`.
    pub fn observe(env: Env, id: u32) {
        let mut note = load(&env, id);
        if note.status != LIVE {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if note.pending {
            panic_with_error!(&env, Error::PaymentPending);
        }
        let t = &note.terms;
        let at = t.observations.get_unchecked(note.next);
        let now = env.ledger().timestamp();
        if now < at {
            panic_with_error!(&env, Error::TooEarly);
        }
        let p = price_at(&env, t, at);
        let level = p.price * BPS / note.strike;
        let last = note.next + 1 == t.observations.len();
        let coupon = if level >= t.coupon_barrier_bps as i128 { t.coupon } else { 0 };
        let mut deliver = 0;
        let (principal, redeems) = if last {
            let back = if level >= t.barrier_bps as i128 {
                t.unit_price
            } else if let Some(d) = &t.delivery {
                // Physical settlement: the token, unit_price / strike of it, instead of the cut principal.
                deliver = delivery_per_unit(&env, t, d, note.strike);
                0
            } else {
                t.unit_price * level / BPS
            };
            (back, true)
        } else if level >= t.autocall_bps as i128 {
            (t.unit_price, true)
        } else {
            (0, false)
        };
        let due = coupon + principal;
        note.last_price = p.price;
        note.last_price_time = p.timestamp;
        let check = note.next + 1;
        if due == 0 && !redeems {
            note.next += 1;
        } else {
            note.due_per_unit = due;
            note.deliver_due = deliver;
            note.due_final = redeems;
            note.due_by = now + t.grace;
            note.pending = true;
        }
        Fixed { id, check, price: p.price, price_time: p.timestamp, due_per_unit: due, redeems }.publish(&env);
        if !redeems {
            call_if_short(&env, id, &mut note);
        }
        save(&env, id, &note);
    }

    /// Pay what the last check found due: from the issuer's unclaimed proceeds first, the rest from `payer` (who
    /// signs). A final payment redeems the note and returns the collateral to the issuer.
    pub fn fund(env: Env, id: u32, payer: Address) {
        payer.require_auth();
        let mut note = load(&env, id);
        if (note.status != LIVE && note.status != UNWINDING) || !note.pending {
            panic_with_error!(&env, Error::NothingPending);
        }
        let total = note.due_per_unit * note.sold as i128;
        let from_proceeds = if note.proceeds < total { note.proceeds } else { total };
        let from_payer = total - from_proceeds;
        if from_payer > 0 {
            token::Client::new(&env, &note.terms.cash).transfer(&payer, &env.current_contract_address(), &from_payer);
        }
        // Physical settlement: the tokens due come from the reserve first, the rest from the payer.
        let deliver_total = note.deliver_due * note.sold as i128;
        let from_reserve = if note.reserve < deliver_total { note.reserve } else { deliver_total };
        let delivered_from_payer = deliver_total - from_reserve;
        if delivered_from_payer > 0 {
            if let Some(d) = &note.terms.delivery {
                token::Client::new(&env, d).transfer(&payer, &env.current_contract_address(), &delivered_from_payer);
            }
        }
        note.reserve -= from_reserve;
        note.delivered_per_unit += note.deliver_due;
        note.deliver_due = 0;
        note.proceeds -= from_proceeds;
        note.paid_per_unit += note.due_per_unit;
        note.due_per_unit = 0;
        note.pending = false;
        if note.due_final {
            note.status = REDEEMED;
            note.call_by = 0;
            token::Client::new(&env, &note.terms.collateral).transfer(
                &env.current_contract_address(),
                &note.terms.issuer,
                &note.terms.collateral_amount,
            );
            return_reserve(&env, &mut note);
        } else {
            note.next += 1;
        }
        save(&env, id, &note);
        Funded {
            id,
            from_proceeds,
            from_payer,
            status: note.status,
            delivered_from_reserve: from_reserve,
            delivered_from_payer,
        }
        .publish(&env);
    }

    /// Anyone, once a payment is past its grace period, or a margin call is past its grace period with the
    /// collateral still under the maintenance level: the note defaults. The collateral and any proceeds the issuer
    /// had not taken belong to the holders, unit for unit.
    pub fn default(env: Env, id: u32) {
        let mut note = load(&env, id);
        let now = env.ledger().timestamp();
        if (note.status == LIVE || note.status == UNWINDING) && note.pending && now > note.due_by {
            declare_default(&env, id, &mut note, MISSED_PAYMENT);
            return;
        }
        if note.status == LIVE && note.call_by != 0 {
            if now <= note.call_by {
                panic_with_error!(&env, Error::NotLate);
            }
            let c = match coverage_of(&env, &note) {
                Ok(c) => c,
                Err(e) => panic_with_error!(&env, e),
            };
            if c.value >= c.maintenance {
                panic_with_error!(&env, Error::Covered);
            }
            declare_default(&env, id, &mut note, MARGIN_CALL);
            return;
        }
        if (note.status == LIVE || note.status == UNWINDING) && note.pending {
            panic_with_error!(&env, Error::NotLate);
        }
        panic_with_error!(&env, Error::NothingPending);
    }

    /// Anyone: value the collateral now. Under the maintenance level with no call open, a margin call opens (the
    /// issuer has the grace period to cover it); covered with a call open, the call ends. Returns whether a call
    /// is open afterwards.
    pub fn margin_call(env: Env, id: u32) -> bool {
        let mut note = load(&env, id);
        if note.status != LIVE {
            panic_with_error!(&env, Error::WrongStatus);
        }
        let c = match coverage_of(&env, &note) {
            Ok(c) => c,
            Err(e) => panic_with_error!(&env, e),
        };
        let short = c.value < c.maintenance;
        match (short, note.call_by != 0) {
            (true, false) => {
                note.call_by = env.ledger().timestamp() + note.terms.grace;
                MarginCalled { id, value: c.value, required: c.maintenance, call_by: note.call_by }.publish(&env);
            }
            (true, true) => panic_with_error!(&env, Error::CallOpen),
            (false, true) => {
                note.call_by = 0;
                MarginCured { id, value: c.value, required: c.maintenance }.publish(&env);
            }
            (false, false) => panic_with_error!(&env, Error::Covered),
        }
        save(&env, id, &note);
        short
    }

    /// Add collateral to a note (`from` signs and pays), while it is open, live or unwinding. A margin call the
    /// addition covers ends.
    pub fn top_up(env: Env, id: u32, from: Address, amount: i128) {
        from.require_auth();
        let mut note = load(&env, id);
        if note.status != OPEN && note.status != LIVE && note.status != UNWINDING {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        token::Client::new(&env, &note.terms.collateral).transfer(&from, &env.current_contract_address(), &amount);
        note.terms.collateral_amount += amount;
        CollateralMoved { id, change: amount, locked: note.terms.collateral_amount }.publish(&env);
        if note.call_by != 0 {
            if let Ok(c) = coverage_of(&env, &note) {
                if c.value >= c.maintenance {
                    note.call_by = 0;
                    MarginCured { id, value: c.value, required: c.maintenance }.publish(&env);
                }
            }
        }
        save(&env, id, &note);
    }

    /// Add delivery tokens to a physically settled note's reserve (`from` signs and pays), while it is open, live
    /// or unwinding. The reserve cannot be taken back during the note's life: what is left goes back to the issuer
    /// when the note ends, and to the holders after a default.
    pub fn deposit_reserve(env: Env, id: u32, from: Address, amount: i128) {
        from.require_auth();
        let mut note = load(&env, id);
        let d = match &note.terms.delivery {
            Some(d) => d.clone(),
            None => panic_with_error!(&env, Error::CashSettled),
        };
        if note.status != OPEN && note.status != LIVE && note.status != UNWINDING {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        token::Client::new(&env, &d).transfer(&from, &env.current_contract_address(), &amount);
        note.reserve += amount;
        save(&env, id, &note);
        ReserveAdded { id, from, amount, held: note.reserve }.publish(&env);
    }

    /// The delivery tokens the final payment would need if the note ended below the barrier: per unit
    /// (unit_price / strike) and for the units sold. Zero for a cash note, and before the strike is fixed.
    pub fn delivery_need(env: Env, id: u32) -> (i128, i128) {
        let note = load(&env, id);
        match &note.terms.delivery {
            Some(d) if note.strike > 0 => {
                let per = delivery_per_unit(&env, &note.terms, d, note.strike);
                (per, per * note.sold as i128)
            }
            _ => (0, 0),
        }
    }

    /// The issuer takes back collateral above the initial level, while the note is open or live, with no margin
    /// call open and no payment waiting.
    pub fn withdraw_collateral(env: Env, id: u32, amount: i128) {
        let mut note = load(&env, id);
        note.terms.issuer.require_auth();
        if note.status != OPEN && note.status != LIVE {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if note.call_by != 0 {
            panic_with_error!(&env, Error::CallOpen);
        }
        if note.pending {
            panic_with_error!(&env, Error::PaymentPending);
        }
        if amount <= 0 || amount >= note.terms.collateral_amount {
            panic_with_error!(&env, Error::BadAmount);
        }
        note.terms.collateral_amount -= amount;
        let c = match coverage_of(&env, &note) {
            Ok(c) => c,
            Err(e) => panic_with_error!(&env, e),
        };
        if c.value < c.initial {
            panic_with_error!(&env, Error::Undercovered);
        }
        token::Client::new(&env, &note.terms.collateral).transfer(
            &env.current_contract_address(),
            &note.terms.issuer,
            &amount,
        );
        save(&env, id, &note);
        CollateralMoved { id, change: -amount, locked: note.terms.collateral_amount }.publish(&env);
    }

    /// Anyone, when the next check has waited `stall_after` seconds past its time and the oracle still has no
    /// price for it: the note unwinds. The issuer owes the principal of every unit within the grace period; paid
    /// (`fund`), the note is redeemed and the collateral returned; unpaid, anyone can declare the default.
    /// Before the strike is fixed, the note is cancelled instead: holders claim back what they paid.
    pub fn unwind(env: Env, id: u32) {
        let mut note = load(&env, id);
        let now = env.ledger().timestamp();
        if note.status == OPEN && note.sold > 0 {
            let at = note.terms.strike_at;
            if now < at + note.terms.stall_after || read_price_at(&env, &note.terms, at).is_ok() {
                panic_with_error!(&env, Error::NotStalled);
            }
            // The money raised goes back unit for unit; the collateral to the issuer.
            note.status = CANCELLED;
            note.paid_per_unit = note.terms.unit_price;
            note.proceeds -= note.terms.unit_price * note.sold as i128;
            token::Client::new(&env, &note.terms.collateral).transfer(
                &env.current_contract_address(),
                &note.terms.issuer,
                &note.terms.collateral_amount,
            );
            return_reserve(&env, &mut note);
            save(&env, id, &note);
            Unwound { id, check: 0, due_per_unit: note.terms.unit_price, due_by: now }.publish(&env);
            return;
        }
        if note.status != LIVE {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if note.pending {
            panic_with_error!(&env, Error::PaymentPending);
        }
        let at = note.terms.observations.get_unchecked(note.next);
        if now < at + note.terms.stall_after || read_price_at(&env, &note.terms, at).is_ok() {
            panic_with_error!(&env, Error::NotStalled);
        }
        note.status = UNWINDING;
        note.call_by = 0;
        note.due_per_unit = note.terms.unit_price;
        note.due_final = true;
        note.due_by = now + note.terms.grace;
        note.pending = true;
        save(&env, id, &note);
        Unwound { id, check: note.next + 1, due_per_unit: note.due_per_unit, due_by: note.due_by }.publish(&env);
    }

    /// Anyone: pay `holder` what note `id` owes them: cash paid since their last claim, and after a default their
    /// share of the collateral. Paid to the holder, whoever calls.
    pub fn claim(env: Env, id: u32, holder: Address) -> (i128, i128) {
        let note = load(&env, id);
        let key = Holder::Stellar(holder.clone());
        let mut p = position(&env, id, &key);
        let (cash, collateral) = owed(&note, &p);
        let delivered = deliverable_to(&note, &p);
        if cash == 0 && collateral == 0 && delivered == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        p.seen = note.paid_per_unit;
        p.carry = 0;
        if note.status == DEFAULTED {
            p.collateral_claimed = true;
        }
        if delivered > 0 {
            p.delivery_claimed = true;
        }
        save_position(&env, id, &key, &p);
        let me = env.current_contract_address();
        if cash > 0 {
            token::Client::new(&env, &note.terms.cash).transfer(&me, &holder, &cash);
        }
        if collateral > 0 {
            token::Client::new(&env, &note.terms.collateral).transfer(&me, &holder, &collateral);
        }
        if delivered > 0 {
            if let Some(d) = &note.terms.delivery {
                token::Client::new(&env, d).transfer(&me, &holder, &delivered);
            }
        }
        Claimed { id, holder, cash, collateral, delivered }.publish(&env);
        (cash, collateral)
    }

    /// The issuer takes subscription money: once the strike is fixed, and never after a default.
    pub fn take_proceeds(env: Env, id: u32) -> i128 {
        let mut note = load(&env, id);
        note.terms.issuer.require_auth();
        if note.status != LIVE && note.status != REDEEMED {
            panic_with_error!(&env, Error::WrongStatus);
        }
        if note.call_by != 0 {
            panic_with_error!(&env, Error::CallOpen);
        }
        let amount = note.proceeds;
        if amount == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        note.proceeds = 0;
        token::Client::new(&env, &note.terms.cash).transfer(
            &env.current_contract_address(),
            &note.terms.issuer,
            &amount,
        );
        save(&env, id, &note);
        ProceedsTaken { id, amount }.publish(&env);
        amount
    }

    pub fn count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    pub fn note(env: Env, id: u32) -> Note {
        load(&env, id)
    }

    pub fn position(env: Env, id: u32, holder: Holder) -> Position {
        position(&env, id, &holder)
    }

    /// The collateral against the principal now (fails while the collateral's price is missing or stale).
    pub fn coverage(env: Env, id: u32) -> Coverage {
        match coverage_of(&env, &load(&env, id)) {
            Ok(c) => c,
            Err(e) => panic_with_error!(&env, e),
        }
    }

    /// What `holder` can claim from note `id` now: (cash, collateral).
    pub fn claimable(env: Env, id: u32, holder: Holder) -> (i128, i128) {
        owed(&load(&env, id), &position(&env, id, &holder))
    }

    /// Delivery tokens `holder` can claim from note `id` now (physical settlement, or the reserve after a default).
    pub fn deliverable(env: Env, id: u32, holder: Holder) -> i128 {
        deliverable_to(&load(&env, id), &position(&env, id, &holder))
    }

    pub fn cctp(env: Env) -> Option<CctpConfig> {
        env.storage().instance().get(&DataKey::Cctp)
    }

    /// USDC held for a remote address that bought nothing with it (`refund_remote` sends it back).
    pub fn refundable(env: Env, domain: u32, holder: BytesN<32>) -> i128 {
        env.storage().persistent().get(&DataKey::Refund(domain, holder)).unwrap_or(0)
    }

    /// The USDC account a Solana holder is paid to, if they named one.
    pub fn payout_to(env: Env, domain: u32, holder: BytesN<32>) -> Option<BytesN<32>> {
        payout_account(&env, domain, &holder)
    }

    /// Anyone: name or change a Solana holder's payout account, with the holder's ed25519 signature over
    /// `payout_message` (the text "StratosNotes payout account", this contract and the account in hex). For a
    /// holder whose burn named none, or whose account changed.
    pub fn set_payout(env: Env, holder: BytesN<32>, account: BytesN<32>, signature: BytesN<64>) {
        if account.to_array() == [0u8; 32] {
            panic_with_error!(&env, Error::BadAmount);
        }
        env.crypto().ed25519_verify(&holder, &payout_message(&env, &account), &signature);
        set_payout_account(&env, SOLANA, &holder, &account);
    }

    // ---------------------------------------------------------------------------------------------------------
    // Investors on other chains, through Circle's CCTP
    // ---------------------------------------------------------------------------------------------------------

    /// Anyone: credit a USDC burn on another chain that was addressed to this contract. `message` and
    /// `attestation` are Circle's, for a burn whose mint recipient and destination caller are Circle's forwarder
    /// and whose hook names this contract as the recipient, followed by the note's number (4 bytes, big-endian)
    /// and the Stellar account (56 characters) that receives collateral if the note defaults.
    ///
    /// The contract checks the attesters' signatures itself, so it does not matter who delivers the message: if
    /// the USDC has not been minted yet it has the forwarder mint it, and each message is credited once. The
    /// address that burned gets as many whole units as the USDC pays for while the book is open; the rest, or
    /// all of it when the book is closed or full, stays refundable to that address on its chain.
    ///
    /// From Solana the hook must also name the buyer's USDC account (32 bytes after the Stellar account), unless
    /// one is already known for them. Without it nothing is bought: the USDC is held, refundable once an account
    /// is named with `set_payout`. Hooks from other chains may leave it out.
    pub fn subscribe_cctp(env: Env, message: Bytes, attestation: Bytes) -> u64 {
        let cfg = cctp_config(&env);
        cctp::verify(&env, &cfg, &message, &attestation);
        let m = cctp::parse(&env, &cfg, &message);
        let credited = DataKey::Credited(m.nonce.clone());
        if env.storage().persistent().has(&credited) {
            panic_with_error!(&env, Error::AlreadyCredited);
        }
        env.storage().persistent().set(&credited, &true);
        env.storage().persistent().extend_ttl(&credited, TTL_THRESHOLD, TTL_EXTEND_TO);
        let me = env.current_contract_address();
        let usdc = token::Client::new(&env, &cfg.usdc);
        if !cctp::TransmitterClient::new(&env, &cfg.transmitter).is_nonce_used(&m.nonce) {
            let before = usdc.balance(&me);
            cctp::ForwarderClient::new(&env, &cfg.forwarder).mint_and_forward(&message, &attestation);
            if usdc.balance(&me) - before != m.received {
                panic_with_error!(&env, Error::MintMismatch);
            }
        }
        if m.source_domain == SOLANA {
            if let Some(a) = &m.payout_to {
                set_payout_account(&env, SOLANA, &m.sender, a);
            }
        }
        let payable = m.source_domain != SOLANA || payout_account(&env, SOLANA, &m.sender).is_some();
        // Units only for a holder who can be paid, in a note that is open, paid in this USDC, and has room;
        // everything else is refundable.
        let mut units: u64 = 0;
        let note = if payable { env.storage().persistent().get::<_, Note>(&DataKey::Note(m.note)) } else { None };
        if let Some(mut note) = note {
            if note.status == OPEN && env.ledger().timestamp() < note.terms.strike_at && note.terms.cash == cfg.usdc {
                let want = (m.received / note.terms.unit_price) as u64;
                let room = note.terms.cap - note.sold;
                units = if want < room { want } else { room };
                if units > 0 {
                    let holder = Holder::Remote(m.source_domain, m.sender.clone());
                    add_units(&env, m.note, &mut note, &holder, units, Some(m.collateral_to.clone()));
                    save(&env, m.note, &note);
                }
            }
        }
        let unit_price = if units > 0 { load(&env, m.note).terms.unit_price } else { 0 };
        let refundable = m.received - unit_price * units as i128;
        if refundable > 0 {
            let key = DataKey::Refund(m.source_domain, m.sender.clone());
            let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
            env.storage().persistent().set(&key, &(held + refundable));
            env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        SubscribedRemote {
            id: m.note,
            domain: m.source_domain,
            from: m.sender,
            nonce: m.nonce,
            received: m.received,
            units,
            refundable,
        }
        .publish(&env);
        units
    }

    /// Anyone: pay a holder on another chain what note `id` owes them. Cash is burned here through CCTP for the
    /// holder's own address on their chain, or on Solana for the USDC account they named (Circle's fee for the
    /// transfer, if any, comes out of it); after a
    /// default their share of the collateral goes to the Stellar account they named. Returns (cash, collateral).
    pub fn claim_remote(env: Env, id: u32, domain: u32, holder: BytesN<32>) -> (i128, i128) {
        let cfg = cctp_config(&env);
        let note = load(&env, id);
        let key = Holder::Remote(domain, holder.clone());
        let mut p = position(&env, id, &key);
        let (owed_cash, collateral) = owed(&note, &p);
        let delivered = deliverable_to(&note, &p);
        // CCTP carries USDC to 6 decimals: what is below that is carried to the holder's next claim.
        let cash = owed_cash - owed_cash % cctp::DECIMALS_FACTOR;
        if cash == 0 && collateral == 0 && delivered == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        let recipient = if cash > 0 { mint_recipient(&env, domain, &holder) } else { holder.clone() };
        p.seen = note.paid_per_unit;
        p.carry = owed_cash - cash;
        if note.status == DEFAULTED {
            p.collateral_claimed = true;
        }
        if delivered > 0 {
            p.delivery_claimed = true;
        }
        let to = p.collateral_to.clone();
        save_position(&env, id, &key, &p);
        if cash > 0 {
            cctp::burn_to(&env, &cfg, cash, domain, &recipient);
        }
        if collateral > 0 {
            match to {
                Some(to) => token::Client::new(&env, &note.terms.collateral).transfer(
                    &env.current_contract_address(),
                    &to,
                    &collateral,
                ),
                None => panic_with_error!(&env, Error::NothingToClaim),
            }
        }
        if delivered > 0 {
            // Delivered tokens stay on Stellar: to the account the holder's hook named, as for collateral.
            match (&note.terms.delivery, &p.collateral_to) {
                (Some(d), Some(to)) => {
                    token::Client::new(&env, d).transfer(&env.current_contract_address(), to, &delivered)
                }
                _ => panic_with_error!(&env, Error::NothingToClaim),
            }
        }
        ClaimedRemote { id, domain, holder, cash, collateral, delivered }.publish(&env);
        (cash, collateral)
    }

    /// Anyone: send back, through CCTP, USDC that arrived for a remote address and bought nothing (on Solana, to
    /// the USDC account the holder named).
    pub fn refund_remote(env: Env, domain: u32, holder: BytesN<32>) -> i128 {
        let cfg = cctp_config(&env);
        let key = DataKey::Refund(domain, holder.clone());
        let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        let amount = held - held % cctp::DECIMALS_FACTOR;
        if amount == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        let recipient = mint_recipient(&env, domain, &holder);
        env.storage().persistent().set(&key, &(held - amount));
        cctp::burn_to(&env, &cfg, amount, domain, &recipient);
        RefundedRemote { domain, holder, amount }.publish(&env);
        amount
    }
}

mod test;
mod test_cctp;
