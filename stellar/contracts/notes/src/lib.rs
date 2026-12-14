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
//! Investors on other chains reach a note through Circle's CCTP (module `cctp`): `subscribe_cctp` takes the
//! attested message of a USDC burn on their chain, has Circle's forwarder mint the USDC here, and gives the units
//! to the address that burned, keyed by its chain. `claim_remote` burns what the note pays that holder back to the
//! same address on its chain. Collateral never crosses: a remote holder names a Stellar account for it when
//! subscribing.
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
    /// Seconds the issuer has to fund a payment after its check.
    pub grace: u64,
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
    /// A remote holder's Stellar account for collateral (the last one they named).
    pub collateral_to: Option<Address>,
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
}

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
}

#[contractevent(topics = ["defaulted"], data_format = "map")]
pub struct Defaulted {
    #[topic]
    pub id: u32,
    pub owed_per_unit: i128,
    pub collateral: i128,
}

#[contractevent(topics = ["claimed"], data_format = "map")]
pub struct Claimed {
    #[topic]
    pub id: u32,
    pub holder: Address,
    pub cash: i128,
    pub collateral: i128,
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
    let oracle = OracleClient::new(env, &terms.oracle);
    let asset = Asset::Other(terms.underlying.clone());
    let now = env.ledger().timestamp();
    let p = match oracle.price(&asset, &at) {
        Some(p) => p,
        None => match oracle.lastprice(&asset) {
            Some(p) if p.timestamp >= at && now.saturating_sub(p.timestamp) <= MAX_PRICE_AGE => p,
            Some(_) => panic_with_error!(env, Error::StalePrice),
            None => panic_with_error!(env, Error::NoPrice),
        },
    };
    if p.price <= 0 {
        panic_with_error!(env, Error::NoPrice);
    }
    p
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
            && terms.cash != terms.collateral;
        let mut before = terms.strike_at;
        for t in terms.observations.iter() {
            ok = ok && t > before;
            before = t;
        }
        if !ok {
            panic_with_error!(&env, Error::BadTerms);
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
            save(&env, id, &note);
            return;
        }
        let p = price_at(&env, &note.terms, note.terms.strike_at);
        note.strike = p.price;
        note.strike_time = p.timestamp;
        note.last_price = p.price;
        note.last_price_time = p.timestamp;
        note.status = LIVE;
        save(&env, id, &note);
        Fixed { id, check: 0, price: p.price, price_time: p.timestamp, due_per_unit: 0, redeems: false }.publish(&env);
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
        let (principal, redeems) = if last {
            let back = if level >= t.barrier_bps as i128 { t.unit_price } else { t.unit_price * level / BPS };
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
            note.due_final = redeems;
            note.due_by = now + t.grace;
            note.pending = true;
        }
        save(&env, id, &note);
        Fixed { id, check, price: p.price, price_time: p.timestamp, due_per_unit: due, redeems }.publish(&env);
    }

    /// Pay what the last check found due: from the issuer's unclaimed proceeds first, the rest from `payer` (who
    /// signs). A final payment redeems the note and returns the collateral to the issuer.
    pub fn fund(env: Env, id: u32, payer: Address) {
        payer.require_auth();
        let mut note = load(&env, id);
        if note.status != LIVE || !note.pending {
            panic_with_error!(&env, Error::NothingPending);
        }
        let total = note.due_per_unit * note.sold as i128;
        let from_proceeds = if note.proceeds < total { note.proceeds } else { total };
        let from_payer = total - from_proceeds;
        if from_payer > 0 {
            token::Client::new(&env, &note.terms.cash).transfer(&payer, &env.current_contract_address(), &from_payer);
        }
        note.proceeds -= from_proceeds;
        note.paid_per_unit += note.due_per_unit;
        note.due_per_unit = 0;
        note.pending = false;
        if note.due_final {
            note.status = REDEEMED;
            token::Client::new(&env, &note.terms.collateral).transfer(
                &env.current_contract_address(),
                &note.terms.issuer,
                &note.terms.collateral_amount,
            );
        } else {
            note.next += 1;
        }
        save(&env, id, &note);
        Funded { id, from_proceeds, from_payer, status: note.status }.publish(&env);
    }

    /// Anyone, once a payment is past its grace period: the note defaults. The collateral and any proceeds the
    /// issuer had not taken belong to the holders, unit for unit.
    pub fn default(env: Env, id: u32) {
        let mut note = load(&env, id);
        if note.status != LIVE || !note.pending {
            panic_with_error!(&env, Error::NothingPending);
        }
        if env.ledger().timestamp() <= note.due_by {
            panic_with_error!(&env, Error::NotLate);
        }
        let owed_per_unit = note.due_per_unit;
        let per_unit = note.proceeds / note.sold as i128;
        note.paid_per_unit += per_unit;
        note.proceeds -= per_unit * note.sold as i128;
        note.pending = false;
        note.status = DEFAULTED;
        save(&env, id, &note);
        Defaulted { id, owed_per_unit, collateral: note.terms.collateral_amount }.publish(&env);
    }

    /// Anyone: pay `holder` what note `id` owes them: cash paid since their last claim, and after a default their
    /// share of the collateral. Paid to the holder, whoever calls.
    pub fn claim(env: Env, id: u32, holder: Address) -> (i128, i128) {
        let note = load(&env, id);
        let key = Holder::Stellar(holder.clone());
        let mut p = position(&env, id, &key);
        let (cash, collateral) = owed(&note, &p);
        if cash == 0 && collateral == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        p.seen = note.paid_per_unit;
        if note.status == DEFAULTED {
            p.collateral_claimed = true;
        }
        save_position(&env, id, &key, &p);
        let me = env.current_contract_address();
        if cash > 0 {
            token::Client::new(&env, &note.terms.cash).transfer(&me, &holder, &cash);
        }
        if collateral > 0 {
            token::Client::new(&env, &note.terms.collateral).transfer(&me, &holder, &collateral);
        }
        Claimed { id, holder, cash, collateral }.publish(&env);
        (cash, collateral)
    }

    /// The issuer takes subscription money: once the strike is fixed, and never after a default.
    pub fn take_proceeds(env: Env, id: u32) -> i128 {
        let mut note = load(&env, id);
        note.terms.issuer.require_auth();
        if note.status != LIVE && note.status != REDEEMED {
            panic_with_error!(&env, Error::WrongStatus);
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

    /// What `holder` can claim from note `id` now: (cash, collateral).
    pub fn claimable(env: Env, id: u32, holder: Holder) -> (i128, i128) {
        owed(&load(&env, id), &position(&env, id, &holder))
    }

    pub fn cctp(env: Env) -> Option<CctpConfig> {
        env.storage().instance().get(&DataKey::Cctp)
    }

    /// USDC held for a remote address that bought nothing with it (`refund_remote` sends it back).
    pub fn refundable(env: Env, domain: u32, holder: BytesN<32>) -> i128 {
        env.storage().persistent().get(&DataKey::Refund(domain, holder)).unwrap_or(0)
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
        // Units only in a note that is open, paid in this USDC, and has room; everything else is refundable.
        let mut units: u64 = 0;
        if let Some(mut note) = env.storage().persistent().get::<_, Note>(&DataKey::Note(m.note)) {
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
    /// holder's own address on their chain (Circle's fee for the transfer, if any, comes out of it); after a
    /// default their share of the collateral goes to the Stellar account they named. Returns (cash, collateral).
    pub fn claim_remote(env: Env, id: u32, domain: u32, holder: BytesN<32>) -> (i128, i128) {
        let cfg = cctp_config(&env);
        let note = load(&env, id);
        let key = Holder::Remote(domain, holder.clone());
        let mut p = position(&env, id, &key);
        let (owed_cash, collateral) = owed(&note, &p);
        // CCTP carries USDC to 6 decimals: what is below that is carried to the holder's next claim.
        let cash = owed_cash - owed_cash % cctp::DECIMALS_FACTOR;
        if cash == 0 && collateral == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        p.seen = note.paid_per_unit;
        p.carry = owed_cash - cash;
        if note.status == DEFAULTED {
            p.collateral_claimed = true;
        }
        let to = p.collateral_to.clone();
        save_position(&env, id, &key, &p);
        if cash > 0 {
            cctp::burn_to(&env, &cfg, cash, domain, &holder);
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
        ClaimedRemote { id, domain, holder, cash, collateral }.publish(&env);
        (cash, collateral)
    }

    /// Anyone: send back, through CCTP, USDC that arrived for a remote address and bought nothing.
    pub fn refund_remote(env: Env, domain: u32, holder: BytesN<32>) -> i128 {
        let cfg = cctp_config(&env);
        let key = DataKey::Refund(domain, holder.clone());
        let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        let amount = held - held % cctp::DECIMALS_FACTOR;
        if amount == 0 {
            panic_with_error!(&env, Error::NothingToClaim);
        }
        env.storage().persistent().set(&key, &(held - amount));
        cctp::burn_to(&env, &cfg, amount, domain, &holder);
        RefundedRemote { domain, holder, amount }.publish(&env);
        amount
    }
}

mod test;
mod test_cctp;
