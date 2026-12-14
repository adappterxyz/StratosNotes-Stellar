#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env,
};

/// A stand-in for Reflector: the test sets the price of a time, and whether the oracle still keeps it.
#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, timestamp: u64, price: i128) {
        env.storage().persistent().set(&timestamp, &price);
        env.storage().instance().set(&symbol_short!("last"), &timestamp);
    }
    pub fn forget(env: Env, timestamp: u64) {
        env.storage().persistent().remove(&timestamp);
    }
    pub fn price(env: Env, _asset: Asset, timestamp: u64) -> Option<PriceData> {
        let t = timestamp / 300 * 300;
        env.storage().persistent().get::<_, i128>(&t).map(|price| PriceData { price, timestamp: t })
    }
    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        let t: u64 = env.storage().instance().get(&symbol_short!("last"))?;
        env.storage().persistent().get::<_, i128>(&t).map(|price| PriceData { price, timestamp: t })
    }
}

const T0: u64 = 1_800_000_000; // a multiple of 300
const USDC: i128 = 10_000_000; // 7 decimals
const XLM: i128 = 10_000_000;
const PX: i128 = 100_000_000_000_000; // 1.0 at the oracle's 14 decimals

struct World<'a> {
    env: Env,
    notes: NotesClient<'a>,
    oracle: MockOracleClient<'a>,
    cash: TokenClient<'a>,
    collateral: TokenClient<'a>,
    issuer: Address,
    alice: Address,
    bob: Address,
}

fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let admin = Address::generate(&env);
    let cash_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let coll_id = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let issuer = Address::generate(&env);
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    StellarAssetClient::new(&env, &cash_id).mint(&issuer, &(10_000 * USDC));
    StellarAssetClient::new(&env, &cash_id).mint(&alice, &(1_000 * USDC));
    StellarAssetClient::new(&env, &cash_id).mint(&bob, &(1_000 * USDC));
    StellarAssetClient::new(&env, &coll_id).mint(&issuer, &(100_000 * XLM));
    let notes = NotesClient::new(&env, &env.register(Notes, (None::<CctpConfig>,)));
    let oracle = MockOracleClient::new(&env, &env.register(MockOracle, ()));
    World {
        cash: TokenClient::new(&env, &cash_id),
        collateral: TokenClient::new(&env, &coll_id),
        env,
        notes,
        oracle,
        issuer,
        alice,
        bob,
    }
}

/// 10 USDC a unit, 100 units, three checks 10 minutes apart, 0.25 USDC coupon at or above 70%, early call at 100%,
/// principal protected down to 60%, 5 minutes to fund, 5,000 XLM locked.
fn terms(w: &World) -> Terms {
    Terms {
        issuer: w.issuer.clone(),
        cash: w.cash.address.clone(),
        collateral: w.collateral.address.clone(),
        collateral_amount: 5_000 * XLM,
        oracle: w.oracle.address.clone(),
        underlying: symbol_short!("BTC"),
        unit_price: 10 * USDC,
        cap: 100,
        strike_at: T0 + 600,
        observations: vec![&w.env, T0 + 1200, T0 + 1800, T0 + 2400],
        coupon: USDC / 4,
        coupon_barrier_bps: 7_000,
        autocall_bps: 10_000,
        barrier_bps: 6_000,
        grace: 300,
    }
}

/// Issue, sell 30 units to Alice and 10 to Bob, and fix the strike at 1.0.
fn live(w: &World) -> u32 {
    let id = w.notes.issue(&terms(w));
    w.notes.subscribe(&id, &w.alice, &30);
    w.notes.subscribe(&id, &w.bob, &10);
    at(w, T0 + 600, PX);
    w.notes.fix_strike(&id);
    id
}

/// Move the clock to `t` and publish the price of that time.
fn at(w: &World, t: u64, price: i128) {
    w.env.ledger().set_timestamp(t);
    w.oracle.set(&t, &price);
}

#[test]
fn issue_locks_collateral_and_subscriptions_pay_in() {
    let w = world();
    let id = w.notes.issue(&terms(&w));
    assert_eq!(id, 1);
    assert_eq!(w.notes.count(), 1);
    assert_eq!(w.collateral.balance(&w.notes.address), 5_000 * XLM);
    w.notes.subscribe(&id, &w.alice, &30);
    assert_eq!(w.cash.balance(&w.alice), 700 * USDC);
    assert_eq!(w.notes.position(&id, &Holder::Stellar(w.alice.clone())).units, 30);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.sold, n.proceeds), (OPEN, 30, 300 * USDC));
    assert_eq!(w.notes.try_subscribe(&id, &w.bob, &71), Err(Ok(soroban_sdk::Error::from_contract_error(Error::OverCap as u32))));
    assert_eq!(w.notes.try_subscribe(&id, &w.bob, &0), Err(Ok(soroban_sdk::Error::from_contract_error(Error::BadAmount as u32))));
    // The issuer cannot take the money before the strike is fixed, and nobody can fix it early.
    assert_eq!(w.notes.try_take_proceeds(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::WrongStatus as u32))));
    assert_eq!(w.notes.try_fix_strike(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::TooEarly as u32))));
    // The book closes at the strike time.
    at(&w, T0 + 600, PX);
    assert_eq!(w.notes.try_subscribe(&id, &w.bob, &1), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NotOpen as u32))));
}

#[test]
fn bad_terms_are_refused() {
    let w = world();
    let mut t = terms(&w);
    t.observations = vec![&w.env, T0 + 1200, T0 + 1200];
    assert_eq!(w.notes.try_issue(&t), Err(Ok(soroban_sdk::Error::from_contract_error(Error::BadTerms as u32))));
    let mut t = terms(&w);
    t.strike_at = T0;
    assert_eq!(w.notes.try_issue(&t), Err(Ok(soroban_sdk::Error::from_contract_error(Error::BadTerms as u32))));
    let mut t = terms(&w);
    t.barrier_bps = 10_001;
    assert_eq!(w.notes.try_issue(&t), Err(Ok(soroban_sdk::Error::from_contract_error(Error::BadTerms as u32))));
    let mut t = terms(&w);
    t.collateral = t.cash.clone();
    assert_eq!(w.notes.try_issue(&t), Err(Ok(soroban_sdk::Error::from_contract_error(Error::BadTerms as u32))));
}

#[test]
fn an_unsold_note_is_cancelled_and_the_collateral_returned() {
    let w = world();
    let id = w.notes.issue(&terms(&w));
    at(&w, T0 + 600, PX);
    w.notes.fix_strike(&id);
    assert_eq!(w.notes.note(&id).status, CANCELLED);
    assert_eq!(w.collateral.balance(&w.issuer), 100_000 * XLM);
}

#[test]
fn coupons_then_an_early_call() {
    let w = world();
    let id = live(&w);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.strike, n.strike_time), (LIVE, PX, T0 + 600));
    assert_eq!(w.notes.try_observe(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::TooEarly as u32))));

    // Check 1 at 90%: a coupon, no call. Funded from the proceeds the issuer has not taken.
    at(&w, T0 + 1200, PX * 9 / 10);
    w.notes.observe(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.pending, n.due_per_unit, n.due_final, n.due_by), (true, USDC / 4, false, T0 + 1500));
    assert_eq!(w.notes.try_observe(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::PaymentPending as u32))));
    let before = w.cash.balance(&w.issuer);
    w.notes.fund(&id, &w.issuer);
    assert_eq!(w.cash.balance(&w.issuer), before, "paid from proceeds");
    assert_eq!(w.notes.note(&id).proceeds, 400 * USDC - 10 * USDC);
    assert_eq!(w.notes.claimable(&id, &Holder::Stellar(w.alice.clone())), (30 * USDC / 4, 0));
    assert_eq!(w.notes.claim(&id, &w.alice), (30 * USDC / 4, 0));
    assert_eq!(w.notes.try_claim(&id, &w.alice), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NothingToClaim as u32))));

    // The issuer takes the rest of the proceeds; the next payment comes from its wallet.
    assert_eq!(w.notes.take_proceeds(&id), 390 * USDC);

    // Check 2 at 105%: called. Principal and coupon, then the collateral goes back.
    at(&w, T0 + 1800, PX * 105 / 100);
    w.notes.observe(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.due_per_unit, n.due_final), (10 * USDC + USDC / 4, true));
    let before = w.cash.balance(&w.issuer);
    w.notes.fund(&id, &w.issuer);
    assert_eq!(before - w.cash.balance(&w.issuer), 40 * (10 * USDC + USDC / 4));
    assert_eq!(w.notes.note(&id).status, REDEEMED);
    assert_eq!(w.collateral.balance(&w.issuer), 100_000 * XLM);
    // Alice claimed coupon 1 already; Bob claims both payments at once.
    assert_eq!(w.notes.claim(&id, &w.alice), (30 * (10 * USDC + USDC / 4), 0));
    assert_eq!(w.notes.claim(&id, &w.bob), (10 * (10 * USDC + USDC / 2), 0));
    assert_eq!(w.cash.balance(&w.notes.address), 0);
    assert_eq!(w.notes.try_observe(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::WrongStatus as u32))));
}

#[test]
fn a_check_below_the_coupon_barrier_owes_nothing_and_moves_on() {
    let w = world();
    let id = live(&w);
    at(&w, T0 + 1200, PX * 65 / 100);
    w.notes.observe(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.pending, n.next, n.last_price), (false, 1, PX * 65 / 100));
    assert_eq!(w.notes.try_fund(&id, &w.issuer), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NothingPending as u32))));
}

#[test]
fn maturity_below_the_barrier_pays_in_proportion() {
    let w = world();
    let id = live(&w);
    for (i, t) in [T0 + 1200, T0 + 1800].iter().enumerate() {
        at(&w, *t, PX * 65 / 100);
        w.notes.observe(&id);
        assert_eq!(w.notes.note(&id).next, i as u32 + 1);
    }
    // Maturity at 50%: under the 60% barrier, so 5 USDC of the 10 comes back, and no coupon.
    at(&w, T0 + 2400, PX / 2);
    w.notes.observe(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.due_per_unit, n.due_final), (5 * USDC, true));
    w.notes.fund(&id, &w.issuer);
    assert_eq!(w.notes.claim(&id, &w.bob), (50 * USDC, 0));
    // The issuer keeps what is left of the proceeds.
    assert_eq!(w.notes.take_proceeds(&id), 200 * USDC);
}

#[test]
fn maturity_at_the_barrier_pays_in_full() {
    let w = world();
    let id = live(&w);
    at(&w, T0 + 1200, PX * 65 / 100);
    w.notes.observe(&id);
    at(&w, T0 + 1800, PX * 65 / 100);
    w.notes.observe(&id);
    at(&w, T0 + 2400, PX * 60 / 100);
    w.notes.observe(&id);
    assert_eq!(w.notes.note(&id).due_per_unit, 10 * USDC);
}

#[test]
fn an_unfunded_payment_defaults_and_holders_take_the_collateral() {
    let w = world();
    let id = live(&w);
    w.notes.take_proceeds(&id);
    at(&w, T0 + 1200, PX);
    w.notes.observe(&id); // called: 10.25 a unit due by T0 + 1500
    assert_eq!(w.notes.try_default(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NotLate as u32))));
    w.env.ledger().set_timestamp(T0 + 1500);
    assert_eq!(w.notes.try_default(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NotLate as u32))));
    w.env.ledger().set_timestamp(T0 + 1501);
    w.notes.default(&id);
    assert_eq!(w.notes.note(&id).status, DEFAULTED);
    assert_eq!(w.notes.try_fund(&id, &w.issuer), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NothingPending as u32))));
    assert_eq!(w.notes.try_take_proceeds(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::WrongStatus as u32))));
    // 5,000 XLM among 40 units.
    assert_eq!(w.notes.claim(&id, &w.alice), (0, 3_750 * XLM));
    assert_eq!(w.notes.claim(&id, &w.bob), (0, 1_250 * XLM));
    assert_eq!(w.notes.try_claim(&id, &w.bob), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NothingToClaim as u32))));
    assert_eq!(w.collateral.balance(&w.notes.address), 0);
}

#[test]
fn a_default_also_hands_holders_the_proceeds_the_issuer_left() {
    let w = world();
    let id = live(&w);
    at(&w, T0 + 1200, PX);
    w.notes.observe(&id);
    w.env.ledger().set_timestamp(T0 + 1501);
    w.notes.default(&id);
    // 400 USDC of proceeds were still in the contract: 10 a unit, with the collateral.
    assert_eq!(w.notes.claim(&id, &w.alice), (300 * USDC, 3_750 * XLM));
    assert_eq!(w.notes.claim(&id, &w.bob), (100 * USDC, 1_250 * XLM));
}

#[test]
fn a_late_check_uses_the_scheduled_price_while_the_oracle_keeps_it() {
    let w = world();
    let id = live(&w);
    w.oracle.set(&(T0 + 1200), &(PX * 9 / 10));
    // Run 20 minutes late, with a newer price out: the check still reads the price of its own time.
    at(&w, T0 + 2400, PX * 2);
    w.notes.observe(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.last_price, n.last_price_time, n.due_final), (PX * 9 / 10, T0 + 1200, false));
}

#[test]
fn without_the_scheduled_price_only_a_fresh_latest_price_is_used() {
    let w = world();
    let id = live(&w);
    at(&w, T0 + 1200, PX * 9 / 10);
    w.oracle.forget(&(T0 + 1200));
    // Nothing kept for the scheduled time, and the latest price is gone too.
    assert_eq!(w.notes.try_observe(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::NoPrice as u32))));
    // A latest price from after the check's time and under 15 minutes old is taken.
    at(&w, T0 + 1500, PX * 8 / 10);
    w.env.ledger().set_timestamp(T0 + 1500 + 901);
    w.oracle.forget(&(T0 + 1200));
    assert_eq!(w.notes.try_observe(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::StalePrice as u32))));
    w.env.ledger().set_timestamp(T0 + 1500 + 900);
    w.notes.observe(&id);
    assert_eq!(w.notes.note(&id).last_price, PX * 8 / 10);
}
