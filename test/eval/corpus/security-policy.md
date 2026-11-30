# Lumora Systems Security Policy

This policy applies to every employee, contractor and visitor who uses Lumora systems or enters a Lumora office.

## Accounts and passwords

- Passwords
  - Must be at least 14 characters long
  - Must be changed every 180 days
  - Must never be reused on another system
- Multi-factor authentication
  - Every account is protected by a Lumora Key hardware token
  - A lost token must be reported within 1 hour

## Data classification

Company data has four levels: Public, Internal, Confidential and Restricted. Restricted data may never leave the Narva data centre, and it may only be opened on a company laptop.

## Devices

All laptops use full-disk encryption with XTS-AES 256. Employees may not install software from outside the company app catalogue.

## Remote access

Connect to the corporate network with the VPN client:

```bash
lumora-vpn connect --profile corp --duration 8h
```

The VPN session closes automatically after 8 hours and has to be started again.

## Reporting an incident

Report any suspected security incident within 2 hours to the security desk at security-desk@lumora.example. Do not try to investigate on your own.

### Severity levels

- Level 1: a single account is affected
- Level 2: several accounts or one server are affected
- Level 3: customer data may have been exposed
