//! Circle's CCTP as the notes contract uses it: reading and checking an attested burn message, and burning USDC
//! here for an address on another chain.
//!
//! A message is 148 bytes of header and a burn body (CCTP V2, the same bytes on every chain):
//!   header  version 4, source domain 4, destination domain 4, nonce 32, sender 32, recipient 32,
//!           destination caller 32, minimum finality 4, finality executed 4
//!   body    version 4, burn token 32, mint recipient 32, amount 32, message sender 32, maximum fee 32,
//!           fee executed 32, expiration 32, hook data
//! A transfer to Stellar names Circle's forwarder as mint recipient; its hook data is 24 zero bytes, a version and
//! the recipient's length (4 bytes each), the recipient's address as text, then the recipient's own data. Ours:
//! the note's number (4 bytes, big-endian), the Stellar account for collateral (56 characters) and, optionally,
//! 32 bytes naming where the holder is paid on their own chain. A burn from Solana needs it: CCTP mints there to a
//! token account, not to the wallet that burned, so the investor names their USDC account in the burn they sign.
//! A hook without it (as Base burns are) still parses.
use soroban_sdk::{contractclient, panic_with_error, token, xdr::ToXdr, Address, Bytes, BytesN, Env};

use crate::{CctpConfig, Error};

/// USDC has 7 decimals on Stellar and 6 in a CCTP message.
pub const DECIMALS_FACTOR: i128 = 10;
const HEADER: u32 = 148;
const HOOK: u32 = HEADER + 228;
const STRKEY: u32 = 56;
/// Header, body, the forwarder's hook fields and ours.
const MESSAGE_LEN: u32 = HOOK + 32 + STRKEY + 4 + STRKEY;
/// The same with the payout account at the end.
const MESSAGE_LEN_PAYOUT: u32 = MESSAGE_LEN + 32;
/// A standard transfer: finalised on the source chain.
const FINALITY_STANDARD: u32 = 2000;

#[contractclient(name = "ForwarderClient")]
pub trait Forwarder {
    fn mint_and_forward(env: Env, message: Bytes, attestation: Bytes);
}

#[contractclient(name = "TransmitterClient")]
pub trait Transmitter {
    fn is_nonce_used(env: Env, nonce: BytesN<32>) -> bool;
    fn is_enabled_attester(env: Env, attester: BytesN<20>) -> bool;
    fn get_signature_threshold(env: Env) -> Option<u32>;
}

#[contractclient(name = "MessengerClient")]
pub trait Messenger {
    #[allow(clippy::too_many_arguments)]
    fn deposit_for_burn(
        env: Env,
        caller: Address,
        amount: i128,
        destination_domain: u32,
        mint_recipient: BytesN<32>,
        burn_token: Address,
        destination_caller: BytesN<32>,
        max_fee: i128,
        min_finality_threshold: u32,
    );
    fn get_min_fee_amount(env: Env, burn_token: Address, amount: i128) -> i128;
}

/// What the notes contract needs from a burn message addressed to it.
pub struct Burn {
    pub source_domain: u32,
    pub nonce: BytesN<32>,
    /// Who burned, on the source chain.
    pub sender: BytesN<32>,
    /// USDC minted here, in Stellar's 7 decimals: the amount less Circle's fee.
    pub received: i128,
    pub note: u32,
    pub collateral_to: Address,
    /// The account the holder is paid to on their chain, if the hook names one (all zeros counts as none).
    pub payout_to: Option<BytesN<32>>,
}

fn bad(env: &Env) -> ! {
    panic_with_error!(env, Error::BadMessage)
}

fn u32_at(env: &Env, m: &Bytes, at: u32) -> u32 {
    let mut b = [0u8; 4];
    m.slice(at..at + 4).copy_into_slice(&mut b);
    let _ = env;
    u32::from_be_bytes(b)
}

fn b32_at(env: &Env, m: &Bytes, at: u32) -> BytesN<32> {
    match BytesN::<32>::try_from(m.slice(at..at + 32)) {
        Ok(b) => b,
        Err(_) => bad(env),
    }
}

/// A 32-byte amount that must fit 127 bits.
fn amount_at(env: &Env, m: &Bytes, at: u32) -> i128 {
    let mut b = [0u8; 32];
    m.slice(at..at + 32).copy_into_slice(&mut b);
    if b[..16].iter().any(|x| *x != 0) || b[16] & 0x80 != 0 {
        bad(env);
    }
    let mut low = [0u8; 16];
    low.copy_from_slice(&b[16..]);
    i128::from_be_bytes(low)
}

/// A contract's 32-byte id: the tail of its address in XDR.
fn contract_id(env: &Env, a: &Address) -> BytesN<32> {
    let x = a.clone().to_xdr(env);
    b32_at(env, &x, x.len() - 32)
}

/// Check that enough of Circle's enabled attesters signed `message`: the same rule as its MessageTransmitter
/// (65-byte signatures over keccak256 of the message, signers in ascending order).
pub fn verify(env: &Env, cfg: &CctpConfig, message: &Bytes, attestation: &Bytes) {
    let transmitter = TransmitterClient::new(env, &cfg.transmitter);
    let threshold = transmitter.get_signature_threshold().unwrap_or(0);
    if threshold == 0 || attestation.len() != 65 * threshold {
        panic_with_error!(env, Error::BadAttestation);
    }
    let digest = env.crypto().keccak256(message);
    let mut last = [0u8; 20];
    for i in 0..threshold {
        let at = 65 * i;
        let sig = match BytesN::<64>::try_from(attestation.slice(at..at + 64)) {
            Ok(s) => s,
            Err(_) => panic_with_error!(env, Error::BadAttestation),
        };
        let v = attestation.get_unchecked(at + 64);
        let recovery = if v >= 27 { v - 27 } else { v };
        if recovery > 1 {
            panic_with_error!(env, Error::BadAttestation);
        }
        let key = env.crypto().secp256k1_recover(&digest, &sig, recovery as u32).to_array();
        let hash = env.crypto().keccak256(&Bytes::from_slice(env, &key[1..])).to_array();
        let mut signer = [0u8; 20];
        signer.copy_from_slice(&hash[12..]);
        if signer <= last || !transmitter.is_enabled_attester(&BytesN::from_array(env, &signer)) {
            panic_with_error!(env, Error::BadAttestation);
        }
        last = signer;
    }
}

/// Read a burn message and check it is one for this contract: sent to this network, minted to Circle's forwarder,
/// forwarded to this contract, of this USDC's size and shape.
pub fn parse(env: &Env, cfg: &CctpConfig, m: &Bytes) -> Burn {
    if m.len() != MESSAGE_LEN && m.len() != MESSAGE_LEN_PAYOUT {
        bad(env);
    }
    if u32_at(env, m, 8) != cfg.domain || b32_at(env, m, HEADER + 36) != contract_id(env, &cfg.forwarder) {
        panic_with_error!(env, Error::NotForUs);
    }
    // The forwarder's hook: 24 zero bytes, version 0, the recipient's length, the recipient as text.
    let mut head = [0u8; 32];
    m.slice(HOOK..HOOK + 32).copy_into_slice(&mut head);
    if head[..28].iter().any(|x| *x != 0) || u32_at(env, m, HOOK + 28) != STRKEY {
        bad(env);
    }
    let mut me = [0u8; STRKEY as usize];
    env.current_contract_address().to_string().copy_into_slice(&mut me);
    let mut to = [0u8; STRKEY as usize];
    m.slice(HOOK + 32..HOOK + 32 + STRKEY).copy_into_slice(&mut to);
    if me != to {
        panic_with_error!(env, Error::NotForUs);
    }
    let amount = amount_at(env, m, HEADER + 68);
    let fee = amount_at(env, m, HEADER + 164);
    if fee > amount {
        bad(env);
    }
    let ours = HOOK + 32 + STRKEY;
    let payout_to = if m.len() == MESSAGE_LEN_PAYOUT {
        let p = b32_at(env, m, MESSAGE_LEN);
        if p.to_array() == [0u8; 32] {
            None
        } else {
            Some(p)
        }
    } else {
        None
    };
    Burn {
        source_domain: u32_at(env, m, 4),
        nonce: b32_at(env, m, 12),
        sender: b32_at(env, m, HEADER + 100),
        received: (amount - fee) * DECIMALS_FACTOR,
        note: u32_at(env, m, ours),
        collateral_to: Address::from_string_bytes(&m.slice(ours + 4..ours + 4 + STRKEY)),
        payout_to,
    }
}

/// Burn `amount` of this contract's USDC (7 decimals, a multiple of DECIMALS_FACTOR) for `recipient` on `domain`.
/// Anyone can deliver the message there. Circle's minimum fee for the transfer, if it sets one, comes out of it.
pub fn burn_to(env: &Env, cfg: &CctpConfig, amount: i128, domain: u32, recipient: &BytesN<32>) {
    let me = env.current_contract_address();
    let messenger = MessengerClient::new(env, &cfg.messenger);
    token::Client::new(env, &cfg.usdc).approve(&me, &cfg.messenger, &amount, &(env.ledger().sequence() + 100));
    let fee = messenger.get_min_fee_amount(&cfg.usdc, &amount);
    messenger.deposit_for_burn(
        &me,
        &amount,
        &domain,
        recipient,
        &cfg.usdc,
        &BytesN::from_array(env, &[0u8; 32]),
        &fee,
        &FINALITY_STANDARD,
    );
}
