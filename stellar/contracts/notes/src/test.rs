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
    pub fn decimals(_env: Env) -> u32 {
        14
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
    /// Prices the collateral (XLM).
    xlm_oracle: MockOracleClient<'a>,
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
    let xlm_oracle = MockOracleClient::new(&env, &env.register(MockOracle, ()));
    xlm_oracle.set(&T0, &PX);
    World {
        xlm_oracle,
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
/// principal protected down to 60%, 5 minutes to fund or to cover a margin call, 5,000 XLM locked at 1.0 USD,
/// counted at 80%, 150% of the principal required at issue and 120% to stay clear of a margin call, an hour for a
/// missing price before the note can unwind.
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
        collateral_oracle: w.xlm_oracle.address.clone(),
        collateral_asset: symbol_short!("XLM"),
        haircut_bps: 8_000,
        initial_bps: 15_000,
        maintenance_bps: 12_000,
        stall_after: 3_600,
        delivery: None,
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

/// The contract error a call failed with.
fn code<T, C>(r: Result<T, Result<soroban_sdk::Error, C>>) -> soroban_sdk::Error {
    match r {
        Err(Ok(e)) => e,
        _ => panic!("the call did not fail with a contract error"),
    }
}

fn err(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

/// Move the clock to `t` and publish XLM's price then.
fn xlm_at(w: &World, t: u64, price: i128) {
    w.env.ledger().set_timestamp(t);
    w.xlm_oracle.set(&t, &price);
}

#[test]
fn issue_needs_the_initial_coverage_for_the_whole_cap() {
    let w = world();
    // 1,000 USDC of principal at 150%: 1,500 USDC; 5,000 XLM at 1.0 counts for 4,000.
    let mut t = terms(&w);
    t.collateral_amount = 1_874 * XLM; // 1,499.2 after the haircut
    assert_eq!(code(w.notes.try_issue(&t)), err(Error::Undercovered));
    t.collateral_amount = 1_875 * XLM;
    w.notes.issue(&t);
    // Coverage terms that make no sense are refused.
    for f in [
        |t: &mut Terms| t.haircut_bps = 0,
        |t: &mut Terms| t.haircut_bps = 10_001,
        |t: &mut Terms| t.maintenance_bps = 0,
        |t: &mut Terms| t.initial_bps = 11_000,
        |t: &mut Terms| t.stall_after = 0,
    ] {
        let mut t = terms(&w);
        f(&mut t);
        assert_eq!(code(w.notes.try_issue(&t)), err(Error::BadTerms));
    }
    // No issue without a fresh price for the collateral.
    w.env.ledger().set_timestamp(T0 + 901);
    let mut t = terms(&w);
    t.strike_at = T0 + 1500;
    t.observations = vec![&w.env, T0 + 2100];
    assert_eq!(code(w.notes.try_issue(&t)), err(Error::StalePrice));
}

#[test]
fn coverage_is_the_collateral_after_the_haircut_against_the_principal() {
    let w = world();
    let id = w.notes.issue(&terms(&w));
    w.notes.subscribe(&id, &w.alice, &30);
    let c = w.notes.coverage(&id);
    // Before the strike the initial level is for the whole cap; maintenance is for what is sold.
    assert_eq!((c.value, c.initial, c.maintenance), (4_000 * USDC, 1_500 * USDC, 360 * USDC));
    xlm_at(&w, T0 + 300, PX / 4);
    assert_eq!(w.notes.coverage(&id).value, 1_000 * USDC);
    w.env.ledger().set_timestamp(T0 + 300 + 901);
    assert_eq!(code(w.notes.try_coverage(&id)), err(Error::StalePrice));
}

#[test]
fn a_margin_call_is_covered_by_a_top_up() {
    let w = world();
    let id = live(&w); // 40 units: 400 USDC of principal, 480 to stay clear
    assert_eq!(w.notes.try_margin_call(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::Covered as u32))));
    // XLM falls to 0.10: 5,000 XLM count for 400 USDC.
    xlm_at(&w, T0 + 900, PX / 10);
    assert!(w.notes.margin_call(&id));
    assert_eq!(w.notes.note(&id).call_by, T0 + 1200);
    assert_eq!(w.notes.try_margin_call(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::CallOpen as u32))));
    // While the call is open the issuer cannot take the proceeds or any collateral, and there is no default yet.
    assert_eq!(w.notes.try_take_proceeds(&id), Err(Ok(soroban_sdk::Error::from_contract_error(Error::CallOpen as u32))));
    assert_eq!(code(w.notes.try_withdraw_collateral(&id, &XLM)), err(Error::CallOpen));
    assert_eq!(code(w.notes.try_default(&id)), err(Error::NotLate));
    // 1,000 XLM more: 6,000 count for 480, the maintenance level. The call ends.
    w.notes.top_up(&id, &w.issuer, &(1_000 * XLM));
    let n = w.notes.note(&id);
    assert_eq!((n.call_by, n.terms.collateral_amount), (0, 6_000 * XLM));
    assert_eq!(w.collateral.balance(&w.notes.address), 6_000 * XLM);
    xlm_at(&w, T0 + 1300, PX / 10);
    assert_eq!(code(w.notes.try_default(&id)), err(Error::NothingPending));
}

#[test]
fn a_call_ends_when_the_price_recovers() {
    let w = world();
    let id = live(&w);
    xlm_at(&w, T0 + 900, PX / 10);
    w.notes.margin_call(&id);
    xlm_at(&w, T0 + 1000, PX);
    assert!(!w.notes.margin_call(&id));
    assert_eq!(w.notes.note(&id).call_by, 0);
}

#[test]
fn an_uncovered_call_defaults_and_holders_take_the_collateral() {
    let w = world();
    let id = live(&w);
    w.notes.take_proceeds(&id);
    xlm_at(&w, T0 + 900, PX / 10);
    w.notes.margin_call(&id);
    // Past the call's grace period, still short: anyone declares the default.
    xlm_at(&w, T0 + 1201, PX / 10);
    w.notes.default(&id);
    assert_eq!(w.notes.note(&id).status, DEFAULTED);
    assert_eq!(w.notes.claim(&id, &w.alice), (0, 3_750 * XLM));
    assert_eq!(w.notes.claim(&id, &w.bob), (0, 1_250 * XLM));
}

#[test]
fn a_call_past_its_time_with_the_price_back_does_not_default() {
    let w = world();
    let id = live(&w);
    xlm_at(&w, T0 + 900, PX / 10);
    w.notes.margin_call(&id);
    xlm_at(&w, T0 + 1500, PX);
    assert_eq!(code(w.notes.try_default(&id)), err(Error::Covered));
    // Nor without a fresh price for the collateral.
    w.env.ledger().set_timestamp(T0 + 1500 + 901);
    assert_eq!(code(w.notes.try_default(&id)), err(Error::StalePrice));
}

#[test]
fn the_strike_opens_a_call_when_the_collateral_is_already_short() {
    let w = world();
    let id = w.notes.issue(&terms(&w));
    w.notes.subscribe(&id, &w.alice, &30);
    w.notes.subscribe(&id, &w.bob, &10);
    xlm_at(&w, T0 + 600, PX / 20);
    w.oracle.set(&(T0 + 600), &PX);
    w.notes.fix_strike(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.call_by), (LIVE, T0 + 900));
}

#[test]
fn the_issuer_takes_back_only_collateral_above_the_initial_level() {
    let w = world();
    let id = live(&w); // 400 USDC of principal: 600 at 150%, 750 XLM at 1.0 after the haircut
    xlm_at(&w, T0 + 700, PX);
    assert_eq!(code(w.notes.try_withdraw_collateral(&id, &(4_251 * XLM))), err(Error::Undercovered));
    w.notes.withdraw_collateral(&id, &(4_250 * XLM));
    assert_eq!(w.notes.note(&id).terms.collateral_amount, 750 * XLM);
    assert_eq!(w.collateral.balance(&w.issuer), 100_000 * XLM - 750 * XLM);
    assert_eq!(code(w.notes.try_withdraw_collateral(&id, &(750 * XLM))), err(Error::BadAmount));
}

#[test]
fn before_the_strike_the_initial_level_is_for_the_whole_cap() {
    let w = world();
    let id = w.notes.issue(&terms(&w)); // 1,000 USDC cap: 1,500 at 150%, 1,875 XLM
    assert_eq!(code(w.notes.try_withdraw_collateral(&id, &(3_126 * XLM))), err(Error::Undercovered));
    w.notes.withdraw_collateral(&id, &(3_125 * XLM));
}

#[test]
fn a_check_with_no_price_for_long_lets_anyone_unwind_and_the_issuer_repays() {
    let w = world();
    let id = live(&w);
    w.notes.take_proceeds(&id);
    // The oracle stops before check 1 (T0 + 1200).
    w.env.ledger().set_timestamp(T0 + 1200 + 3_599);
    assert_eq!(code(w.notes.try_unwind(&id)), err(Error::NotStalled));
    w.env.ledger().set_timestamp(T0 + 1200 + 3_600);
    w.notes.unwind(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.due_per_unit, n.due_final, n.due_by), (UNWINDING, 10 * USDC, true, T0 + 4_800 + 300));
    assert_eq!(code(w.notes.try_observe(&id)), err(Error::WrongStatus));
    assert_eq!(code(w.notes.try_take_proceeds(&id)), err(Error::WrongStatus));
    // The issuer repays the principal: redeemed, collateral back.
    w.notes.fund(&id, &w.issuer);
    assert_eq!(w.notes.note(&id).status, REDEEMED);
    assert_eq!(w.collateral.balance(&w.issuer), 100_000 * XLM);
    assert_eq!(w.notes.claim(&id, &w.alice), (300 * USDC, 0));
}

#[test]
fn an_unwind_the_issuer_does_not_pay_defaults() {
    let w = world();
    let id = live(&w);
    w.notes.take_proceeds(&id);
    w.env.ledger().set_timestamp(T0 + 4_800);
    w.notes.unwind(&id);
    w.env.ledger().set_timestamp(T0 + 5_101);
    w.notes.default(&id);
    assert_eq!(w.notes.note(&id).status, DEFAULTED);
    assert_eq!(w.notes.claim(&id, &w.bob), (0, 1_250 * XLM));
}

#[test]
fn a_check_whose_price_is_there_cannot_be_unwound() {
    let w = world();
    let id = live(&w);
    w.oracle.set(&(T0 + 1200), &PX);
    w.env.ledger().set_timestamp(T0 + 1200 + 3_600);
    assert_eq!(code(w.notes.try_unwind(&id)), err(Error::NotStalled));
}

#[test]
fn a_strike_with_no_price_for_long_cancels_the_note_and_refunds_holders() {
    let w = world();
    let id = w.notes.issue(&terms(&w));
    w.notes.subscribe(&id, &w.alice, &30);
    w.env.ledger().set_timestamp(T0 + 600);
    assert_eq!(code(w.notes.try_fix_strike(&id)), err(Error::NoPrice));
    w.env.ledger().set_timestamp(T0 + 600 + 3_599);
    assert_eq!(code(w.notes.try_unwind(&id)), err(Error::NotStalled));
    w.env.ledger().set_timestamp(T0 + 600 + 3_600);
    w.notes.unwind(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.proceeds), (CANCELLED, 0));
    assert_eq!(w.collateral.balance(&w.issuer), 100_000 * XLM);
    assert_eq!(w.notes.claim(&id, &w.alice), (300 * USDC, 0));
    assert_eq!(w.cash.balance(&w.alice), 1_000 * USDC);
    assert_eq!(code(w.notes.try_take_proceeds(&id)), err(Error::WrongStatus));
}

// ---- Physical settlement -------------------------------------------------------------------------------------

/// A physically settled note on `aaa`, the asset code every test asset contract has (the contract checks that
/// the delivery token's code is the underlying's): 10 USDC a unit, so `unit_price / strike` is 10 tokens at a
/// strike of 1.0. Alice 30 units, Bob 10, strike fixed at 1.0. The issuer holds 1,000 tokens.
fn physical<'a>(w: &World<'a>) -> (u32, TokenClient<'a>) {
    let admin = Address::generate(&w.env);
    let token = w.env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&w.env, &token).mint(&w.issuer, &(1_000 * XLM));
    let mut t = terms(w);
    t.underlying = symbol_short!("aaa");
    t.delivery = Some(token.clone());
    let id = w.notes.issue(&t);
    w.notes.subscribe(&id, &w.alice, &30);
    w.notes.subscribe(&id, &w.bob, &10);
    at(w, T0 + 600, PX);
    w.notes.fix_strike(&id);
    (id, TokenClient::new(&w.env, &token))
}

/// Run the three checks at `price` (below the coupon barrier and the early call: nothing until maturity).
fn to_maturity(w: &World, id: u32, price: i128) {
    for t in [T0 + 1200, T0 + 1800, T0 + 2400] {
        at(w, t, price);
        w.notes.observe(&id);
    }
}

#[test]
fn the_delivery_token_must_be_the_underlyings() {
    let w = world();
    let token = w.env.register_stellar_asset_contract_v2(Address::generate(&w.env)).address();
    let mut t = terms(&w);
    t.delivery = Some(token); // code `aaa`, underlying BTC
    assert_eq!(code(w.notes.try_issue(&t)), err(Error::BadTerms));
    t.delivery = Some(t.cash.clone());
    t.underlying = symbol_short!("aaa");
    assert_eq!(code(w.notes.try_issue(&t)), err(Error::BadTerms));
    // A cash note has no reserve.
    let id = w.notes.issue(&terms(&w));
    assert_eq!(code(w.notes.try_deposit_reserve(&id, &w.issuer, &1)), err(Error::CashSettled));
}

#[test]
fn below_the_barrier_holders_get_the_token_from_the_reserve() {
    let w = world();
    let (id, token) = physical(&w);
    assert_eq!(w.notes.delivery_need(&id), (10 * XLM, 400 * XLM));
    w.notes.deposit_reserve(&id, &w.issuer, &(450 * XLM));
    to_maturity(&w, id, PX / 2); // 50%: under the 60% barrier
    let n = w.notes.note(&id);
    assert_eq!((n.due_per_unit, n.deliver_due, n.pending), (0, 10 * XLM, true));
    let issuer_before = token.balance(&w.issuer);
    w.notes.fund(&id, &w.issuer);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.delivered_per_unit, n.reserve), (REDEEMED, 10 * XLM, 0));
    // The 50 left over went back with the collateral.
    assert_eq!(token.balance(&w.issuer), issuer_before + 50 * XLM);
    assert_eq!(w.notes.deliverable(&id, &Holder::Stellar(w.alice.clone())), 300 * XLM);
    assert_eq!(w.notes.claim(&id, &w.alice), (0, 0));
    assert_eq!(token.balance(&w.alice), 300 * XLM);
    w.notes.claim(&id, &w.bob);
    assert_eq!(token.balance(&w.bob), 100 * XLM);
    assert_eq!(code(w.notes.try_claim(&id, &w.alice)), err(Error::NothingToClaim));
    assert_eq!(token.balance(&w.notes.address), 0);
}

#[test]
fn a_short_reserve_is_made_up_by_the_payer() {
    let w = world();
    let (id, token) = physical(&w);
    w.notes.deposit_reserve(&id, &w.issuer, &(100 * XLM));
    to_maturity(&w, id, PX / 2);
    let before = token.balance(&w.issuer);
    w.notes.fund(&id, &w.issuer);
    assert_eq!(token.balance(&w.issuer), before - 300 * XLM);
    assert_eq!(token.balance(&w.notes.address), 400 * XLM);
}

#[test]
fn an_unfunded_delivery_defaults_and_holders_share_the_reserve_and_collateral() {
    let w = world();
    let (id, token) = physical(&w);
    w.notes.deposit_reserve(&id, &w.issuer, &(200 * XLM));
    to_maturity(&w, id, PX / 2);
    w.env.ledger().set_timestamp(T0 + 2400 + 301);
    w.notes.default(&id);
    let n = w.notes.note(&id);
    assert_eq!((n.status, n.delivered_per_unit, n.reserve), (DEFAULTED, 5 * XLM, 0));
    // Alice: 30 of 40 units of the 5,000 XLM collateral, the 400 USDC proceeds and the 200-token reserve.
    assert_eq!(w.notes.claim(&id, &w.alice), (300 * USDC, 3_750 * XLM));
    assert_eq!(token.balance(&w.alice), 150 * XLM);
}

#[test]
fn at_or_above_the_barrier_a_physical_note_pays_cash_and_returns_the_reserve() {
    let w = world();
    let (id, token) = physical(&w);
    w.notes.deposit_reserve(&id, &w.issuer, &(400 * XLM));
    to_maturity(&w, id, PX * 65 / 100);
    let n = w.notes.note(&id);
    assert_eq!((n.due_per_unit, n.deliver_due), (10 * USDC, 0));
    w.notes.fund(&id, &w.issuer);
    assert_eq!(token.balance(&w.issuer), 1_000 * XLM);
    assert_eq!(w.notes.claim(&id, &w.alice), (300 * USDC, 0));
    assert_eq!(token.balance(&w.alice), 0);
}

#[test]
fn the_reserve_cannot_be_added_after_the_note_ends() {
    let w = world();
    let (id, _) = physical(&w);
    to_maturity(&w, id, PX * 65 / 100);
    w.notes.fund(&id, &w.issuer);
    assert_eq!(code(w.notes.try_deposit_reserve(&id, &w.issuer, &XLM)), err(Error::WrongStatus));
}
